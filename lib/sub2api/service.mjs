import { dirname, join } from 'node:path';
import { createVersionCache } from '../core/gateway-version.mjs';
import { HttpError, config, normalizeEmail } from '../config.mjs';
import {
  computeEffectiveAccountStatus,
  computeTimerState,
  isDoubleFullPairPending,
} from '../core/quota-state.mjs';
import { WakeupScheduler } from '../core/wakeup-scheduler.mjs';
import { createAccountWakeupStore } from '../core/wakeup-store.mjs';
import { createAdapterRegistry } from './adapters/index.mjs';
import { asNumber } from './adapters/helpers.mjs';
import { AccountCachePool, CacheCell } from './cache-pool.mjs';
import { Sub2ApiClient } from './client.mjs';
import { createGatewayReader } from './gateway-reader.mjs';
import { SUB2API_SAMPLE_INTERVAL_MS, createQuotaHistoryStore } from './quota-history.mjs';
import { QuotaResetStore } from './reset-store.mjs';

const DEFAULT_CACHE_MS = SUB2API_SAMPLE_INTERVAL_MS;
const RESET_FRESH_MS = 60_000;
const RETRY_MS = 15_000;
const ERROR_RETRY_MS = 3_000;
const MODEL_CACHE_MS = 300_000;
const RESET_TIMEOUT_MS = 45_000;
const FIVE_HOURS_MS = 5 * 60 * 60_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60_000;

function resolveSubscriptionExpiresAt(plan, subscriptionExpiresAt) {
  if (!subscriptionExpiresAt) return null;
  if (String(plan || '').trim().toLowerCase() === 'free') return null;
  return subscriptionExpiresAt;
}

function accountWakeupKey(account, fallbackId) {
  return normalizeEmail(account?.email) || `id:${fallbackId}`;
}

function buildGroupSummaries(accounts) {
  const map = new Map();
  for (const account of accounts) {
    const groups =
      Array.isArray(account.groups) && account.groups.length > 0
        ? account.groups
        : [
            {
              key: `platform:${account.platform}`,
              name: account.platformDisplayName,
              platform: account.platform,
            },
          ];
    for (const g of groups) {
      const key = g.key;
      if (!map.has(key)) {
        map.set(key, { key, name: g.name, platform: g.platform, count: 0 });
      }
      map.get(key).count++;
    }
  }
  return [...map.values()];
}

function pickPrimaryWeeklyWindow(quota, adapter) {
  const windows = Array.isArray(quota?.windows) ? quota.windows : [];
  if (!windows.length) return null;
  if (adapter?.primaryWeeklyWindowId) {
    const exact = windows.find((w) => w.id === adapter.primaryWeeklyWindowId);
    if (exact) return exact;
  }
  return windows.find((w) => w.isWeekly) || windows[0] || null;
}

/**
 * Injectable, multi-platform Sub2API gateway service with generation-based cache invalidation,
 * per-pool wakeup scheduling & annotation, SSOT `timerState`/`effectiveStatus`, batch polling,
 * and RAII `dispose()`.
 */
export function createSub2ApiService({
  client = new Sub2ApiClient(),
  adapters = createAdapterRegistry(),
  historyStore = createQuotaHistoryStore(),
  resetStore = new QuotaResetStore(),
  wakeupStore = createAccountWakeupStore(join(dirname(config.historyFile), 'codex-wakeup-state.json')),
  now = () => Date.now(),
  sampleIntervalMs = SUB2API_SAMPLE_INTERVAL_MS,
  cacheTtlMs = DEFAULT_CACHE_MS,
  errorRetryMs = ERROR_RETRY_MS,
  isEmailManagedExternally = () => false,
  adminUrl = null,
} = {}) {
  const reader = createGatewayReader({ client, adapters, historyStore, now });
  const accountsCell = new CacheCell();
  const lifetime = new AbortController();
  const version = createVersionCache(() => client.readVersion(lifetime.signal), now);
  const cachePool = new AccountCachePool();
  const wakeupsInFlight = new Set();
  const manualWakeupAt = new Map();
  const scheduler = new WakeupScheduler({
    jitterMinMs: config.autoWeeklyWakeupJitterMinMs,
    jitterMaxMs: config.autoWeeklyWakeupJitterMaxMs,
  });

  let sampleTimer = null;
  let sampleRunning = false;
  let disposed = false;

  function annotateQuota(account, quota, atMs) {
    if (!quota) return null;
    const key = accountWakeupKey(account, account.id);
    const annotateWindow = (win) => {
      const fullWindowMs = win.isWeekly ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
      const samples = historyStore.getWindowSamples(account.id, win.id, fullWindowMs, atMs);
      const scopedWakeup = win.poolKey ? wakeupStore.getAccountStatus(key, win.poolKey) : null;
      const timerState = computeTimerState({
        usedPercent: win.usedPercent,
        resetAt: win.resetAt,
        windowId: win.id,
        windowMs: fullWindowMs,
        fetchedAt: quota.fetchedAt,
        now: atMs,
        samples,
        wakeup: scopedWakeup,
      });
      return { ...win, timerState };
    };
    const windows = (Array.isArray(quota.windows) ? quota.windows : []).map(annotateWindow);
    const byId = new Map(windows.map((w) => [w.id, w]));
    const quotaGroups = (Array.isArray(quota.quotaGroups) ? quota.quotaGroups : []).map((g) => ({
      ...g,
      windows: (Array.isArray(g.windows) ? g.windows : []).map(
        (w) => byId.get(w.id) || annotateWindow(w)
      ),
    }));
    return { ...quota, windows, quotaGroups };
  }

  function isAccountManagedExternally(account, quota) {
    const adapter = adapters.get(account.platform);
    if (!adapter?.supportsExternalSuppression) return false;
    const email = quota?.email || account.email;
    return Boolean(email && isEmailManagedExternally(email));
  }

  function accountSummary(account, atMs) {
    const { weeklyUsed, weeklyResetAt, weeklyUpdatedAt, ...summary } = account;
    const adapter = adapters.get(account.platform);
    const quotaCache = cachePool.peek(account.id)?.quota;
    const cachedQuota = quotaCache?.data || null;
    const liveQuota = quotaCache && !quotaCache.error ? cachedQuota : null;
    const displayWin = pickPrimaryWeeklyWindow(cachedQuota, adapter);
    const fallbackWinId = displayWin?.id || adapter?.primaryWeeklyWindowId || null;
    const savedWin = fallbackWinId ? historyStore.latest(account.id, fallbackWinId) : null;
    const snapshots = [
      {
        t: Date.parse(cachedQuota?.fetchedAt),
        remainingPercent: displayWin?.usedPercent == null ? null : 100 - displayWin.usedPercent,
        resetAt: displayWin?.resetAt || null,
      },
      {
        t: Date.parse(weeklyUpdatedAt),
        remainingPercent: weeklyUsed == null ? null : Math.max(0, 100 - weeklyUsed),
        resetAt: weeklyResetAt,
      },
      savedWin,
    ];
    const newest = snapshots
      .filter(
        (snap) =>
          snap &&
          Number.isFinite(snap.t) &&
          snap.t <= atMs + 60_000 &&
          Number.isFinite(snap.remainingPercent) &&
          (!snap.resetAt || Date.parse(snap.resetAt) > atMs)
      )
      .sort((a, b) => b.t - a.t)[0];

    const effectiveStatus = computeEffectiveAccountStatus(account, liveQuota, atMs);
    const plan = cachedQuota?.plan || summary.plan;
    const subscriptionExpiresAt = resolveSubscriptionExpiresAt(plan, summary.subscriptionExpiresAt);
    return {
      ...summary,
      plan,
      subscriptionExpiresAt,
      planLabel: adapter?.formatPlanLabel?.(plan) || '',
      quotaLayout: adapter?.quotaLayout || 'flat',
      creditLabel: adapter?.creditLabel || 'Credits',
      email: cachedQuota?.email || summary.email,
      supportsReset: Boolean(adapter?.supportsReset),
      supportsWakeup: Boolean(adapter?.supportsWakeup),
      effectiveStatus,
      weeklyRemaining: newest?.remainingPercent ?? null,
      weeklyFetchedAt: newest ? new Date(newest.t).toISOString() : null,
      quotaStale: Boolean(quotaCache?.error && cachedQuota),
      managedExternally: isAccountManagedExternally(account, liveQuota),
    };
  }

  function getPendingDoubleFullPools(account, atMs = now()) {
    const adapter = adapters.get(account.platform);
    if (!adapter?.supportsWakeup) return [];
    const caches = cachePool.peek(account.id);
    const rawQuota = !caches?.quota.error ? caches?.quota.data : null;
    if (!rawQuota || isAccountManagedExternally(account, rawQuota)) return [];

    const effectiveStatus = computeEffectiveAccountStatus(account, rawQuota, atMs);
    if (!effectiveStatus.healthyForWakeup) return [];

    const annotated = annotateQuota(account, rawQuota, atMs);
    return adapter
      .doubleFullPairs(annotated.windows)
      .filter((pair) => isDoubleFullPairPending(pair.fiveHour, pair.weekly))
      .map((pair) => pair.poolKey);
  }

  function scheduleAutoWeeklyWakeups() {
    const cfg = wakeupStore.getConfig();
    if (!cfg.enabled || disposed) {
      scheduler.cancelAll();
      return;
    }

    const accounts = Array.isArray(accountsCell.data) ? accountsCell.data : [];
    const seenKeys = new Set();
    const atMs = now();
    const candidates = [];

    for (const account of accounts) {
      const accountKey = accountWakeupKey(account, account.id);
      const pendingPools = getPendingDoubleFullPools(account, atMs);
      for (const poolKey of pendingPools) {
        const candKey = `${accountKey}::${poolKey}`;
        if (seenKeys.has(candKey)) continue;
        seenKeys.add(candKey);

        if (
          !wakeupStore.canAutoTrigger(
            accountKey,
            atMs,
            {
              cooldownMs: config.autoWeeklyWakeupCooldownMs,
              retryMs: config.autoWeeklyWakeupRetryMs,
            },
            poolKey
          )
        ) {
          continue;
        }

        const targetId = account.id;
        candidates.push({
          key: candKey,
          accountId: targetId,
          poolKey,
          isEligible: () => {
            if (!wakeupStore.getConfig().enabled || disposed) return false;
            const liveAccount = accountsCell.data?.find((a) => a.id === targetId);
            if (!liveAccount || accountWakeupKey(liveAccount, liveAccount.id) !== accountKey) {
              return false;
            }
            return getPendingDoubleFullPools(liveAccount, now()).includes(poolKey);
          },
          run: () => wakeupAccount({ accountId: targetId, trigger: 'auto-weekly', poolKey }),
        });
      }
    }

    scheduler.reconcile({
      enabled: cfg.enabled,
      candidates,
      isInFlight: (c) =>
        wakeupsInFlight.has(`${c.accountId}::${c.poolKey}`) || wakeupsInFlight.has(c.key),
    });
  }

  async function loadAccountsList({ force = false, ttlMs = cacheTtlMs } = {}) {
    await accountsCell.load(reader.readAccounts, {
      force,
      ttlMs,
      retryMs: RETRY_MS,
      errorRetryMs,
      now,
    });
    if (!accountsCell.error && Array.isArray(accountsCell.data)) {
      cachePool.prune(new Set(accountsCell.data.map((a) => a.id)));
    }
    return accountsCell.generation;
  }

  async function sampleOnce() {
    if (sampleRunning || disposed) return;
    sampleRunning = true;
    try {
      const tickTtlMs = Math.max(RETRY_MS, cacheTtlMs - 30_000);
      const startGen = await loadAccountsList({ ttlMs: tickTtlMs });
      if (disposed || accountsCell.error || !Array.isArray(accountsCell.data)) return;

      const list = accountsCell.data;
      const todayGenSnapshot = new Map(list.map((a) => [a.id, cachePool.get(a.id).today.generation]));
      try {
        const batchStats = await reader.readTodayBatch(list);
        if (!disposed && accountsCell.generation === startGen) {
          const ts = now();
          for (const account of list) {
            if (!batchStats.has(account.id)) continue;
            const expectedGen = todayGenSnapshot.get(account.id);
            cachePool.get(account.id).today.setValueIfGeneration(batchStats.get(account.id), ts, expectedGen);
          }
        }
      } catch (err) {
        console.warn('[Sub2API] batch today-stats failed, falling back to per-account:', err?.message || err);
      }

      for (const account of list) {
        if (disposed || accountsCell.generation !== startGen) break;
        const caches = cachePool.get(account.id);
        await caches.quota.load(() => reader.readQuota(account), {
          ttlMs: tickTtlMs,
          retryMs: RETRY_MS,
          errorRetryMs,
          now,
        });
        if (disposed || accountsCell.generation !== startGen) break;
        if (now() - caches.today.lastAttemptAt >= tickTtlMs || !caches.today.data) {
          await caches.today.load(() => reader.readToday(account.id), {
            ttlMs: tickTtlMs,
            retryMs: RETRY_MS,
            errorRetryMs,
            now,
          });
        }
      }

      if (!disposed && accountsCell.generation === startGen) {
        scheduleAutoWeeklyWakeups();
      }
    } finally {
      sampleRunning = false;
    }
  }

  function startSampling() {
    if (sampleTimer || disposed) return () => dispose();
    void sampleOnce().catch((err) => {
      console.warn('[Sub2API] initial sample failed:', err?.message || err);
    });
    sampleTimer = setInterval(() => {
      void sampleOnce().catch((err) => {
        console.warn('[Sub2API] scheduled sample failed:', err?.message || err);
      });
    }, sampleIntervalMs);
    sampleTimer.unref?.();
    return () => dispose();
  }

  function dispose() {
    disposed = true;
    lifetime.abort();
    version.clear();
    if (sampleTimer) {
      clearInterval(sampleTimer);
      sampleTimer = null;
    }
    scheduler.dispose();
  }

  function invalidateAccounts() {
    accountsCell.invalidate();
  }

  async function getUsage({ accountId, force = false, detail = false, isAdmin = true } = {}) {
    await loadAccountsList({ force, ttlMs: cacheTtlMs });
    const accounts = accountsCell.data;
    if (!accounts) throw accountsCell.error;
    const requested = accountId ? accounts.find((entry) => entry.id === accountId) || null : null;
    if (force && accountId && !requested) {
      throw new HttpError(404, `未找到账号：${accountId}`);
    }
    const account = requested || accounts[0];
    const listError = accountsCell.error?.message || null;
    const groups = buildGroupSummaries(accounts);
    if (!account) return { accounts, groups, activeAccountId: null, listError };

    const adapter = adapters.get(account.platform);
    const caches = cachePool.get(account.id);
    const activeCooldownMs = caches.quota.error ? errorRetryMs : RETRY_MS;
    const cooldownRemainingSec =
      force && caches.quota.lastAttemptAt
        ? Math.max(0, Math.ceil((activeCooldownMs - (now() - caches.quota.lastAttemptAt)) / 1_000))
        : 0;
    const forceRefresh = force && cooldownRemainingSec === 0;

    const jobs = [
      caches.quota.load(() => reader.readQuota(account), {
        force: forceRefresh,
        ttlMs: cacheTtlMs,
        retryMs: RETRY_MS,
        errorRetryMs,
        now,
      }),
      caches.today.load(() => reader.readToday(account.id), {
        force: forceRefresh,
        ttlMs: cacheTtlMs,
        retryMs: RETRY_MS,
        errorRetryMs,
        now,
      }),
    ];
    if (detail) {
      jobs.push(
        caches.models.load(() => reader.readModels(account.id), {
          force: forceRefresh,
          ttlMs: MODEL_CACHE_MS,
          retryMs: RETRY_MS,
          errorRetryMs,
          now,
        }),
        caches.history.load(() => reader.readHistory(account.id), {
          force: forceRefresh,
          ttlMs: cacheTtlMs,
          retryMs: RETRY_MS,
          errorRetryMs,
          now,
        })
      );
    }
    await Promise.all(jobs);

    const atMs = now();
    const key = accountWakeupKey(account, account.id);
    const wakeup = wakeupStore.getAccountStatus(key);
    const wakeupByPool = wakeupStore.getAccountPools(key);
    const rawQuota = caches.quota.data || null;
    const liveQuota = caches.quota.error ? null : rawQuota;
    const annotatedQuota = annotateQuota(account, rawQuota, atMs);
    const quotaTrend = historyStore.details(account.id, liveQuota, atMs);
    const quotaPredictions = Object.fromEntries(
      quotaTrend.windows.map(({ id, burnPctPerHour, etaMinutes, willExhaustBeforeReset, exhausted }) => [
        id,
        { burnPctPerHour, etaMinutes, willExhaustBeforeReset, exhausted },
      ])
    );
    const resetPendingReason =
      detail && adapter?.supportsReset ? resetStore.reconcile(account.id, liveQuota) : null;
    const effectiveStatus = computeEffectiveAccountStatus(account, liveQuota, atMs);
    const managedExternally = isAccountManagedExternally(account, liveQuota);
    const plan = rawQuota?.plan || account.plan;
    const subscriptionExpiresAt = resolveSubscriptionExpiresAt(plan, account.subscriptionExpiresAt);

    return {
      accounts: accounts.map((entry) => accountSummary(entry, atMs)),
      groups,
      activeAccountId: account.id,
      activePlatform: account.platform,
      quotaLayout: adapter?.quotaLayout || 'flat',
      creditLabel: adapter?.creditLabel || 'Credits',
      planLabel: adapter?.formatPlanLabel?.(plan) || '',
      subscriptionExpiresAt,
      supportsReset: Boolean(adapter?.supportsReset),
      supportsWakeup: Boolean(adapter?.supportsWakeup),
      effectiveStatus,
      ...(annotatedQuota || {}),
      quotaPredictions,
      wakeup,
      wakeupByPool,
      wakeupSuppressedReason: managedExternally ? 'managed-by-local-agy' : null,
      wakeupConfig: wakeupStore.getConfig(),
      today: caches.today.data || null,
      modelCount: caches.models.data?.length ?? null,
      ...(detail
        ? {
            models: caches.models.data || null,
            stats: caches.history.data || null,
            quotaHistory: quotaTrend,
            resetPending: Boolean(resetPendingReason),
            resetPendingReason,
            adminUrl: isAdmin ? (typeof adminUrl === 'function' ? adminUrl() : adminUrl) : null,
          }
        : {}),
      todayError: caches.today.error?.message || null,
      modelsError: caches.models.error?.message || null,
      statsError: detail ? caches.history.error?.message || null : null,
      listError,
      stale: Boolean(caches.quota.error && caches.quota.data),
      error: caches.quota.error?.message || null,
      cooldownRemainingSec,
    };
  }

  async function setScheduling(body) {
    const { accountId, schedulable } = body || {};
    if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId) || typeof schedulable !== 'boolean') {
      throw new HttpError(400, '需要指定账号和调度状态');
    }
    try {
      await client.request(`/admin/accounts/${accountId}/schedulable`, '未能确认调度设置，请刷新后核对', {
        method: 'POST',
        body: { schedulable },
      });
      return { accountId, schedulable };
    } finally {
      invalidateAccounts();
    }
  }

  async function recoverAccount(body) {
    const { accountId, kind } = body || {};
    if (
      typeof accountId !== 'string' ||
      !/^[1-9]\d*$/.test(accountId) ||
      !['error', 'rate-limit', 'temporary-pause', 'overload'].includes(kind)
    ) {
      throw new HttpError(400, '需要指定账号和恢复操作');
    }

    const accountPath = `/admin/accounts/${accountId}`;
    const account = await client.request(accountPath, '暂时无法核实账号状态');
    const adapter = adapters.matchAccount(account);
    const recoveryFields = {
      'rate-limit': account.rate_limit_reset_at,
      'temporary-pause': account.temp_unschedulable_until,
      overload: account.overload_until,
    };
    const readyForRecovery =
      kind === 'error'
        ? account.status === 'error'
        : account.status === 'active' && Date.parse(recoveryFields[kind]) > now();

    if (!adapter || !readyForRecovery) {
      invalidateAccounts();
      throw new HttpError(409, '账号状态已经变化，已刷新当前状态');
    }

    try {
      await client.request(`${accountPath}/clear-error`, '未能确认账号已恢复，请刷新后核对', {
        method: 'POST',
      });
      return { accountId };
    } finally {
      invalidateAccounts();
    }
  }

  async function resetQuota(body) {
    const { accountId, expectedCredits } = body || {};
    if (
      typeof accountId !== 'string' ||
      !/^[1-9]\d*$/.test(accountId) ||
      !Number.isSafeInteger(expectedCredits) ||
      expectedCredits < 1
    ) {
      throw new HttpError(400, '请刷新额度后确认要重置的账号及剩余次数');
    }
    if (!Array.isArray(accountsCell.data)) {
      await loadAccountsList({ ttlMs: cacheTtlMs });
    }
    if (!accountsCell.data && accountsCell.error) throw accountsCell.error;
    const account = accountsCell.data?.find((a) => a.id === accountId);
    if (!account) {
      throw new HttpError(404, `未找到受支持的账号：${accountId}`);
    }
    const adapter = adapters.get(account.platform);
    if (!adapter?.supportsReset || !adapter.resetQuota) {
      throw new HttpError(400, '该平台账号不支持重置次数');
    }
    if (resetStore.isInFlight(accountId)) throw new HttpError(409, '此账号正在重置，请等待结果');
    if (!resetStore.isAvailable) throw new HttpError(503, '暂时无法读取额度重置记录');
    if (resetStore.get(accountId)?.confirmed === false) {
      throw new HttpError(409, '上次重置结果未知，已暂停此账号的重置，请在 Sub2API 核对');
    }

    resetStore.markInFlight(accountId);
    try {
      const before = await adapter.fetchQuota(client, accountId);
      historyStore.record(accountId, before, now());
      if (resetStore.pendingReason(accountId, before)) {
        throw new HttpError(409, '上次重置的剩余次数仍在核对，请查看同步结果');
      }
      if (before.resetCredits !== expectedCredits || !(Date.parse(before.fetchedAt) > now() - RESET_FRESH_MS)) {
        throw new HttpError(409, '重置次数已变化或未同步，请刷新后重新确认');
      }
      const state = { credits: before.resetCredits, startedAt: Math.floor(now() / 1000) * 1000, confirmed: false };
      try {
        resetStore.save(accountId, state);
      } catch {
        throw new HttpError(503, '暂时无法保存额度重置记录');
      }

      let result;
      try {
        result = await adapter.resetQuota(client, accountId, RESET_TIMEOUT_MS);
      } catch (error) {
        if (error?.upstreamStatus >= 400 && error?.upstreamStatus < 500) {
          try {
            resetStore.save(accountId, null);
          } catch {
            console.warn('[Sub2API quota] Could not clear rejected reset record');
          }
          if (error.upstreamStatus === 401 || error.upstreamStatus === 403) {
            throw new HttpError(502, 'Sub2API 额度凭据失效或权限不足');
          }
          throw new HttpError(error.upstreamStatus, 'Sub2API 拒绝了本次额度重置，未消耗重置次数');
        }
        return { accountId, outcome: 'pending' };
      }

      try {
        resetStore.save(accountId, { ...state, confirmed: true });
      } catch {
        console.warn('[Sub2API quota] Could not record the confirmed reset');
      }
      return {
        accountId,
        outcome: 'confirmed',
        windowsReset: asNumber(result.windows_reset),
        cacheRefreshed: result.cache_refreshed === true,
        accountStateRecovered: result.account_state_recovered === true,
        hasWarning: Boolean(result.warning_code),
      };
    } finally {
      resetStore.clearInFlight(accountId);
      invalidateAccounts();
      cachePool.invalidateQuota(accountId, { clearData: true });
    }
  }

  async function acknowledgeReset(body) {
    const { accountId } = body || {};
    if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId)) {
      throw new HttpError(400, '需要指定要解除暂停的账号');
    }
    if (resetStore.isInFlight(accountId)) throw new HttpError(409, '此账号正在重置，请等待结果');
    if (!resetStore.isAvailable) throw new HttpError(503, '暂时无法读取额度重置记录');
    const saved = resetStore.get(accountId);
    const canAck =
      saved &&
      (saved.confirmed === false ||
        (saved.confirmed === true && now() - saved.startedAt >= RESET_FRESH_MS));
    if (!canAck) return { accountId, cleared: false };
    try {
      resetStore.save(accountId, null);
    } catch {
      throw new HttpError(503, '暂时无法更新额度重置记录');
    }
    invalidateAccounts();
    cachePool.invalidateQuota(accountId, { clearData: true });
    return { accountId, cleared: true };
  }

  async function wakeupAccount({ accountId, trigger = 'manual', poolKey = null } = {}) {
    if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId)) {
      throw new HttpError(400, '需要指定要触发请求的账号');
    }
    if (resetStore.isInFlight(accountId)) {
      if (trigger === 'manual') throw new HttpError(409, '此账号正在重置额度，请稍候');
      return { ok: true, succeeded: false, skipped: true };
    }

    if (!Array.isArray(accountsCell.data)) {
      await loadAccountsList({ ttlMs: cacheTtlMs });
    }
    if (!accountsCell.data && accountsCell.error) throw accountsCell.error;
    const account = accountsCell.data?.find((entry) => entry.id === accountId) || null;
    if (!account) {
      if (trigger === 'manual') throw new HttpError(404, `未找到账号：${accountId}`);
      return { ok: true, succeeded: false, skipped: true };
    }

    const adapter = adapters.get(account.platform);
    if (!adapter?.supportsWakeup) {
      throw new HttpError(400, '该平台账号暂不支持触发请求');
    }

    const existingQuota = cachePool.peek(accountId)?.quota?.data || null;
    const knownGroups = Array.isArray(existingQuota?.quotaGroups) ? existingQuota.quotaGroups : [];
    const windowPoolKeys = [
      ...new Set(
        (Array.isArray(existingQuota?.windows) ? existingQuota.windows : [])
          .map((w) => (typeof w?.poolKey === 'string' && w.poolKey.trim() ? w.poolKey.trim() : null))
          .filter(Boolean)
      ),
    ];
    const knownPoolKeys = knownGroups.length > 0 ? knownGroups.map((g) => g.key) : windowPoolKeys;
    const requestedPool = typeof poolKey === 'string' && poolKey.trim() ? poolKey.trim() : null;
    if (requestedPool && knownPoolKeys.length > 0 && !knownPoolKeys.includes(requestedPool)) {
      throw new HttpError(400, `无效的模型池：${requestedPool}`);
    }

    const pairs = existingQuota ? adapter.doubleFullPairs(existingQuota.windows || []) : [];
    let resolvedPoolKey = requestedPool;
    if (!resolvedPoolKey) {
      if (pairs.length === 1) resolvedPoolKey = pairs[0].poolKey;
      else if (knownPoolKeys.length > 0) resolvedPoolKey = knownPoolKeys[0];
      else if (adapter.quotaLayout === 'grouped') {
        throw new HttpError(400, '请先刷新额度或指定要唤醒的模型池');
      } else {
        resolvedPoolKey = adapter.platform;
      }
    }

    const key = accountWakeupKey(account, accountId);
    const scopedKey = `${key}::${resolvedPoolKey}`;
    const scopedAcctKey = `${accountId}::${resolvedPoolKey}`;

    if (wakeupsInFlight.has(scopedAcctKey) || wakeupsInFlight.has(scopedKey)) {
      if (trigger === 'manual') throw new HttpError(409, '该模型池已有进行中的触发请求，请稍候');
      return { ok: true, succeeded: false, skipped: true };
    }

    if (trigger === 'manual' && config.manualWakeupCooldownMs > 0) {
      const lastTs = manualWakeupAt.get(scopedKey) || 0;
      const elapsed = now() - lastTs;
      if (lastTs > 0 && elapsed < config.manualWakeupCooldownMs) {
        return {
          ok: true,
          succeeded: false,
          skipped: true,
          cooldownRemainingSec: Math.ceil((config.manualWakeupCooldownMs - elapsed) / 1000),
          accountId,
          poolKey: resolvedPoolKey,
          trigger,
          wakeup: wakeupStore.getAccountStatus(key, resolvedPoolKey),
          wakeupByPool: wakeupStore.getAccountPools(key),
          wakeupConfig: wakeupStore.getConfig(),
        };
      }
    }

    if (
      trigger === 'auto-weekly' &&
      !wakeupStore.canAutoTrigger(
        key,
        now(),
        {
          cooldownMs: config.autoWeeklyWakeupCooldownMs,
          retryMs: config.autoWeeklyWakeupRetryMs,
        },
        resolvedPoolKey
      )
    ) {
      return { ok: true, succeeded: false, skipped: true };
    }

    wakeupsInFlight.add(scopedAcctKey);
    wakeupsInFlight.add(scopedKey);
    if (trigger === 'manual') manualWakeupAt.set(scopedKey, now());

    let modelId = null;
    try {
      const caches = cachePool.get(accountId);
      if (!Array.isArray(caches.models.data)) {
        await caches.models.load(() => reader.readModels(accountId), {
          ttlMs: MODEL_CACHE_MS,
          retryMs: RETRY_MS,
          errorRetryMs,
          now,
        });
      }
      modelId = adapter.selectWakeupModel(caches.models.data || [], resolvedPoolKey);
      if (adapter.quotaLayout === 'grouped' && !modelId) {
        throw new HttpError(
          caches.models.error ? 502 : 400,
          caches.models.error
            ? caches.models.error.message
            : `当前账号无可用于「${resolvedPoolKey}」模型池的测试模型`
        );
      }

      await client.testAccount(accountId, modelId);

      const record = wakeupStore.recordResult(key, {
        ok: true,
        trigger,
        modelLabel: modelId || '默认测试模型',
        poolKey: resolvedPoolKey,
      });
      invalidateAccounts();
      cachePool.invalidateQuota(accountId, { clearData: false });

      return {
        ok: true,
        succeeded: true,
        skipped: false,
        cooldownRemainingSec: 0,
        accountId,
        poolKey: resolvedPoolKey,
        modelLabel: record?.lastModel || modelId || '默认测试模型',
        trigger,
        triggeredAt: record?.lastAt || new Date(now()).toISOString(),
        wakeup: record,
        wakeupByPool: wakeupStore.getAccountPools(key),
        wakeupConfig: wakeupStore.getConfig(),
      };
    } catch (error) {
      const msg = String(error?.message || '触发请求失败').slice(0, 240);
      const record = wakeupStore.recordResult(key, {
        ok: false,
        trigger,
        modelLabel: modelId,
        poolKey: resolvedPoolKey,
        error: msg,
      });
      return {
        ok: true,
        succeeded: false,
        skipped: false,
        cooldownRemainingSec: 0,
        accountId,
        poolKey: resolvedPoolKey,
        error: msg,
        trigger,
        triggeredAt: record?.lastAt || new Date(now()).toISOString(),
        wakeup: record,
        wakeupByPool: wakeupStore.getAccountPools(key),
        wakeupConfig: wakeupStore.getConfig(),
      };
    } finally {
      wakeupsInFlight.delete(scopedAcctKey);
      wakeupsInFlight.delete(scopedKey);
    }
  }

  function updateWakeupConfig({ enabled } = {}) {
    const updated = wakeupStore.updateConfig({ enabled });
    scheduleAutoWeeklyWakeups();
    return { ok: true, wakeupConfig: updated };
  }

  return {
    startSampling,
    sampleOnce,
    dispose,
    getUsage,
    getVersion: version.getVersion,
    invalidateAccounts,
    setScheduling,
    recoverAccount,
    resetQuota,
    acknowledgeReset,
    wakeupAccount,
    updateWakeupConfig,
  };
}
