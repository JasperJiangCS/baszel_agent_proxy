import { readFile } from 'node:fs/promises';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config, HttpError, normalizeEmail, writeFileAtomically } from './config.mjs';
import { CODEX_SAMPLE_INTERVAL_MS, createCodexQuotaHistory } from './codex-quota-history.mjs';
import {
  buildWakeupRecord,
  canAutoTriggerRecord,
  sanitizeWakeupRecord,
} from './wakeup.mjs';

const CACHE_MS = CODEX_SAMPLE_INTERVAL_MS;
const RESET_FRESH_MS = 60_000;
const RETRY_MS = 15_000;
const MODEL_CACHE_MS = 300_000;
const RESET_TIMEOUT_MS = 45_000;
const RESET_CHECK_MS = 60_000;
const TEST_TIMEOUT_MS = 45_000;
const resetStateFile = join(dirname(config.historyFile), 'codex-quota-resets.json');
const codexWakeupStateFile = join(dirname(config.historyFile), 'codex-wakeup-state.json');
const WINDOWS = [
  { id: '5h', seconds: 5 * 60 * 60 },
  { id: '7d', seconds: 7 * 24 * 60 * 60 },
];

let accountCache = {};
const accountDetails = new Map();
const quotaHistory = createCodexQuotaHistory();
const resetsInFlight = new Set();
const resetStates = loadResetStates();
const codexWakeupsInFlight = new Set();
const manualCodexWakeupAt = new Map();
const codexAutoWakeupTimers = new Map();
const codexWakeupStore = createCodexWakeupStore(codexWakeupStateFile);

function createCodexWakeupStore(stateFile) {
  let state = { version: 1, config: { enabled: true }, accounts: {} };
  let loaded = false;

  function save() {
    writeFileAtomically(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    try {
      const mode = statSync(stateFile).mode & 0o777;
      if (mode !== 0o600) chmodSync(stateFile, 0o600);
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      const enabled =
        typeof parsed?.config?.enabled === 'boolean' ? parsed.config.enabled : true;
      const accounts = {};
      if (parsed?.accounts && typeof parsed.accounts === 'object') {
        for (const [k, raw] of Object.entries(parsed.accounts)) {
          const cleanKey = typeof k === 'string' && k.trim() ? k.trim().toLowerCase() : '';
          const rec = sanitizeWakeupRecord(raw);
          if (cleanKey && rec) accounts[cleanKey] = rec;
        }
      }
      state = { version: 1, config: { enabled }, accounts };
    } catch {
      // Missing or invalid state starts clean and writes lazily on first mutation.
    }
  }

  return {
    getConfig() {
      ensureLoaded();
      return { enabled: Boolean(state.config.enabled) };
    },
    updateConfig({ enabled } = {}) {
      ensureLoaded();
      if (typeof enabled !== 'boolean') {
        throw new HttpError(400, 'enabled 必须为布尔值');
      }
      state = { ...state, config: { enabled } };
      save();
      return { enabled };
    },
    getAccountStatus(accountKey) {
      ensureLoaded();
      const rec = accountKey ? state.accounts[accountKey] : null;
      return rec ? { ...rec } : null;
    },
    recordResult(accountKey, result) {
      ensureLoaded();
      if (!accountKey) return null;
      const next = buildWakeupRecord(state.accounts[accountKey], result);
      state.accounts[accountKey] = next;
      save();
      return { ...next };
    },
    canAutoTrigger(accountKey, nowMs = Date.now(), opts = {}) {
      ensureLoaded();
      return canAutoTriggerRecord(accountKey ? state.accounts[accountKey] : null, nowMs, opts);
    },
  };
}

function codexAccountKey(account, fallbackId) {
  return normalizeEmail(account?.email) || `id:${fallbackId}`;
}

function loadResetStates() {
  try {
    const entries = JSON.parse(readFileSync(resetStateFile, 'utf8'));
    if (!Array.isArray(entries) || !entries.every(([id, state]) =>
      /^[1-9]\d*$/.test(id) && Number.isSafeInteger(state?.credits) && state.credits > 0 &&
      Number.isFinite(state.startedAt) && typeof state.confirmed === 'boolean')) {
      throw new Error('Invalid quota reset state');
    }
    return new Map(entries);
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    console.warn('[Codex quota] Could not read quota reset state');
    return null;
  }
}

function saveResetState(accountId, state) {
  const updated = new Map(resetStates);
  if (state) updated.set(accountId, state);
  else updated.delete(accountId);
  writeFileAtomically(resetStateFile, JSON.stringify([...updated]), { mode: 0o600 });
  if (state) resetStates.set(accountId, state);
  else resetStates.delete(accountId);
}

function pendingResetReason(accountId, quota) {
  if (!resetStates) return 'unavailable';
  const state = resetStates.get(accountId);
  if (!state) return null;
  // A later balance cannot tell us whether a request with a lost response succeeded.
  if (!state.confirmed) return 'unknown';

  const fetchedAt = Date.parse(quota?.fetchedAt);
  if (!Number.isSafeInteger(quota?.resetCredits) || !(fetchedAt >= state.startedAt)) return 'balance';
  if (quota.resetCredits < state.credits) return null;
  return fetchedAt < state.startedAt + RESET_CHECK_MS || quota.resetCredits === state.credits ? 'balance' : null;
}

function reconcileReset(accountId, quota) {
  if (resetsInFlight.has(accountId)) return 'in-flight';
  const reason = pendingResetReason(accountId, quota);
  if (reason) return reason;
  if (resetStates.has(accountId)) {
    try {
      saveResetState(accountId, null);
    } catch {
      console.warn('[Codex quota] Could not clear the reconciled reset record');
    }
  }
  return null;
}

function asDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0
    ? new Date(value).toISOString()
    : null;
}

function asNumber(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function fromEpochSeconds(value) {
  if (!Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

async function readSub2apiKey() {
  if (!process.env.CREDENTIALS_DIRECTORY) {
    throw new HttpError(503, 'Sub2API 额度连接尚未配置');
  }
  const credentialPath = join(process.env.CREDENTIALS_DIRECTORY, 'sub2api-codex.key');
  const key = (await readFile(credentialPath, 'utf8').catch(() => '')).trim();
  if (!key) throw new HttpError(503, 'Sub2API 额度连接尚未配置');
  return key;
}

export async function sub2apiRequest(path, unavailableMessage, { method = 'GET', body, timeoutMs = 12_000 } = {}) {
  const key = await readSub2apiKey();

  try {
    const response = await fetch(config.sub2apiUrl + path, {
      method,
      headers: { 'x-api-key': key, Accept: 'application/json', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      const err = new HttpError(502, 'Sub2API 额度凭据失效或权限不足');
      err.upstreamStatus = response.status;
      throw err;
    }
    if (!response.ok) {
      const err = new HttpError(502, unavailableMessage);
      err.upstreamStatus = response.status;
      throw err;
    }
    const { code, data } = await response.json();
    if (code !== 0 || !data) throw new HttpError(502, unavailableMessage);
    return data;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, unavailableMessage);
  }
}

export function isCodexWindowResetPending(window, fetchedAt = null, now = Date.now(), wakeup = null) {
  if (window?.usedPercent !== 0) return false;
  const fullWindowMs = window.id === '7d' ? 7 * 24 * 60 * 60_000 : 5 * 60 * 60_000;
  const parsedFetched = fetchedAt ? Date.parse(fetchedAt) : NaN;
  const refMs = Number.isFinite(parsedFetched) ? parsedFetched : now;
  const resetMs = Date.parse(window?.resetAt);
  if (!Number.isFinite(resetMs) || resetMs <= 0) return true;
  // Right after a successful wakeup, usedPercent can still round to 0% and resetAt sits
  // just seconds inside fullWindowMs (within the 2m jitter margin); recognize it immediately.
  if (wakeup?.lastStatus === 'ok' && wakeup?.lastAt) {
    const wakeMs = Date.parse(wakeup.lastAt);
    if (
      Number.isFinite(wakeMs) &&
      wakeMs <= refMs + 5_000 &&
      refMs - wakeMs < 5 * 60_000 &&
      resetMs > refMs &&
      resetMs <= wakeMs + fullWindowMs + 5_000
    ) {
      return false;
    }
  }
  return resetMs - refMs >= fullWindowMs - 2 * 60_000;
}

function isCodexAccountHealthy(account, now = Date.now(), { ignoreRateLimit = false } = {}) {
  if (!account || account.status !== 'active' || account.schedulable === false) return false;
  if (account.expiresAt && Date.parse(account.expiresAt) <= now) return false;
  // Stale rateLimitUntil can persist in Sub2API after an early/global quota reset.
  const blockers = ignoreRateLimit
    ? [account.pausedUntil, account.overloadUntil]
    : [account.rateLimitUntil, account.pausedUntil, account.overloadUntil];
  for (const until of blockers) {
    if (until && Date.parse(until) > now) return false;
  }
  return true;
}

export function isCodexDoubleFullUnstarted(account, quota, now = Date.now(), wakeup = null) {
  if (!isCodexAccountHealthy(account, now, { ignoreRateLimit: true })) return false;
  const windows = quota?.windows;
  if (!Array.isArray(windows)) return false;
  const w5h = windows.find((w) => w?.id === '5h');
  const w7d = windows.find((w) => w?.id === '7d');
  return Boolean(
    w5h &&
      w7d &&
      isCodexWindowResetPending(w5h, quota.fetchedAt, now, wakeup) &&
      isCodexWindowResetPending(w7d, quota.fetchedAt, now, wakeup)
  );
}

const NON_STANDARD_CODEX_MODEL_RE =
  /(?:^|[-_\s])(?:image|audio|video|realtime|tts|stt|transcribe|embed(?:ding)?|moderation|search|research|review|spark|whisper|dall-?e|sora)(?:$|[-_\s\d])/;

function isStandardCodexTextModel(model) {
  const id = typeof model?.id === 'string' ? model.id.trim().toLowerCase() : '';
  if (!id) return false;
  const name = typeof model?.name === 'string' ? model.name.trim().toLowerCase() : '';
  return !NON_STANDARD_CODEX_MODEL_RE.test(id) && !NON_STANDARD_CODEX_MODEL_RE.test(name);
}

function scoreCodexModel(model) {
  const text = `${model?.id || ''} ${model?.name || ''}`.toLowerCase();
  let score = 40;
  if (text.includes('nano')) score = 0;
  else if (text.includes('mini')) score = 10;
  else if (text.includes('codex')) score = 20;
  else if (text.includes('gpt')) score = 30;
  if (/\b(?:pro|max)\b|-pro|-max/.test(text)) score += 50;
  return score;
}

export function selectLightestCodexModel(models = []) {
  const list = Array.isArray(models)
    ? models.filter((m) => m && typeof m.id === 'string' && m.id.trim() && isStandardCodexTextModel(m))
    : [];
  if (list.length === 0) return null;
  const sorted = list.slice().sort((a, b) => scoreCodexModel(a) - scoreCodexModel(b));
  return sorted[0].id;
}

function extractUpstreamErrorMessage(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (typeof parsed?.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return '';
}

async function sub2apiTestAccount(accountId, modelId = null) {
  const key = await readSub2apiKey();
  const unavailableMessage = 'Sub2API 无法触发该 Codex 账号请求';

  let response;
  try {
    response = await fetch(`${config.sub2apiUrl}/admin/accounts/${accountId}/test`, {
      method: 'POST',
      headers: {
        'x-api-key': key,
        Accept: 'text/event-stream, application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(modelId ? { model_id: modelId } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, unavailableMessage);
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const rawBody = await response.text().catch(() => '');

  if (response.status === 401) {
    const upstreamMsg = extractUpstreamErrorMessage(rawBody);
    throw new HttpError(
      502,
      (upstreamMsg
        ? `Sub2API 凭据未通过认证：${upstreamMsg}`
        : 'Sub2API 额度凭据失效或未通过认证'
      ).slice(0, 240)
    );
  }
  if (response.status === 403) {
    const upstreamMsg = extractUpstreamErrorMessage(rawBody);
    throw new HttpError(
      502,
      (upstreamMsg
        ? `Sub2API 密钥权限不足（需 Full Access 管理密钥）：${upstreamMsg}`
        : 'Sub2API 密钥权限不足（受限密钥无权调用账号测试接口，需 Full Access 管理密钥）'
      ).slice(0, 240)
    );
  }

  if (!response.ok) {
    const errMsg = extractUpstreamErrorMessage(rawBody) || unavailableMessage;
    throw new HttpError(response.status >= 400 && response.status < 500 ? response.status : 502, errMsg);
  }

  if (contentType.includes('application/json') || (rawBody.trim().startsWith('{') && !rawBody.includes('data:'))) {
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      throw new HttpError(502, unavailableMessage);
    }
    if (parsed?.code !== 0) {
      throw new HttpError(502, String(parsed?.message || parsed?.error || unavailableMessage).slice(0, 240));
    }
    return { ok: true };
  }

  // Parse SSE stream strictly ignoring any text/content chunks so model replies never leak.
  let completed = false;
  let failedMsg = null;
  for (const line of rawBody.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) continue;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') continue;
    if (!payloadStr.startsWith('{')) continue;
    let evt;
    try {
      evt = JSON.parse(payloadStr);
    } catch {
      continue;
    }
    if (evt?.type === 'test_complete') {
      if (evt.success === true) completed = true;
      else failedMsg = String(evt.error || evt.message || '账号测试失败');
    } else if (evt?.type === 'error') {
      failedMsg = String(evt.error || evt.message || '账号测试失败');
    }
  }

  if (failedMsg) {
    throw new HttpError(502, failedMsg.slice(0, 240));
  }
  if (!completed) {
    throw new HttpError(502, '账号测试响应提前中断，未收到完成确认');
  }
  return { ok: true };
}

function textValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function readAccounts() {
  const accounts = new Map();
  const message = 'Sub2API 暂时无法读取 Codex 账号列表';
  let pages = 1;
  for (let page = 1; page <= pages; page++) {
    const data = await sub2apiRequest(`/admin/accounts?platform=openai&type=oauth&page_size=100&page=${page}`, message);
    if (!Array.isArray(data.items) || !Number.isSafeInteger(data.pages) || data.pages < 0) {
      throw new HttpError(502, message);
    }
    pages = data.pages;
    for (const account of data.items) {
      if (account.platform !== 'openai' || account.type !== 'oauth' ||
          !Number.isSafeInteger(account.id) || account.id <= 0) continue;
      const id = String(account.id);
      accounts.set(id, {
        id,
        name: textValue(account.name) || `账号 #${id}`,
        plan: textValue(account.credentials?.plan_type),
        email: textValue(account.credentials?.email) || textValue(account.extra?.email),
        status: account.status,
        errorMessage: textValue(account.error_message)?.slice(0, 300) || null,
        schedulable: account.schedulable,
        concurrency: asNumber(account.concurrency),
        rateLimitUntil: asDate(account.rate_limit_reset_at),
        overloadUntil: asDate(account.overload_until),
        pausedUntil: asDate(account.temp_unschedulable_until),
        expiresAt: asDate(account.expires_at),
        weeklyUsed: asNumber(account.extra?.codex_7d_used_percent),
        weeklyResetAt: asDate(account.extra?.codex_7d_reset_at),
        weeklyUpdatedAt: asDate(account.extra?.codex_usage_updated_at),
      });
    }
  }
  for (const id of accountDetails.keys()) {
    if (!accounts.has(id)) accountDetails.delete(id);
  }
  return [...accounts.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

async function readQuota(accountId) {
  const data = await sub2apiRequest(
    `/admin/openai/accounts/${accountId}/quota`,
    'Sub2API 暂时无法读取此账号的 Codex 额度',
  );
  const limits = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window];
  const quota = {
    fetchedAt: fromEpochSeconds(data.fetched_at),
    email: textValue(data.email),
    credits: data.credits ? {
      hasCredits: data.credits.has_credits === true,
      unlimited: data.credits.unlimited === true,
      balance: typeof data.credits.balance === 'string' && /^[0-9]+(?:\.[0-9]+)?$/.test(data.credits.balance)
        ? data.credits.balance : null,
    } : null,
    resetCredits: asNumber(data.rate_limit_reset_credits?.available_count),
    windows: WINDOWS.map(({ id, seconds }) => {
      const window = limits.find((limit) => limit?.limit_window_seconds === seconds);
      return {
        id,
        usedPercent: Number.isFinite(window?.used_percent)
          ? Math.min(100, Math.max(0, window.used_percent))
          : null,
        resetAt: fromEpochSeconds(window?.reset_at),
      };
    }),
  };
  quotaHistory.record(accountId, quota);
  return quota;
}

function usageCounts(data) {
  return {
    requests: asNumber(data.requests),
    tokens: asNumber(data.tokens),
    upstreamErrors: asNumber(data.upstream_errors),
  };
}

async function readToday(accountId) {
  const data = await sub2apiRequest(
    `/admin/accounts/${accountId}/today-stats`,
    '暂时无法读取今日网关用量',
  );
  return { ...usageCounts(data), standardCost: asNumber(data.standard_cost) };
}

async function readModels(accountId) {
  const message = '暂时无法读取账号模型清单';
  const models = await sub2apiRequest(`/admin/accounts/${accountId}/models`, message);
  if (!Array.isArray(models)) throw new HttpError(502, message);
  return models.filter((model) => typeof model.id === 'string' && model.id)
    .map((model) => ({ id: model.id, name: typeof model.display_name === 'string' ? model.display_name : model.id }));
}

async function readHistory(accountId) {
  const message = '暂时无法读取近 14 天网关用量';
  const stats = await sub2apiRequest(`/admin/accounts/${accountId}/stats?days=13`, message);
  if (!stats.summary || !Array.isArray(stats.history)) throw new HttpError(502, message);
  const summary = stats.summary;
  const history = stats.history
    .filter((day) => typeof day.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.date))
    .map((day) => ({ date: day.date, ...usageCounts(day), standardCost: asNumber(day.cost) }));
  return {
    history,
    todayDate: typeof summary.today?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(summary.today.date)
      ? summary.today.date : null,
    totals: {
      requests: asNumber(summary.total_requests),
      tokens: asNumber(summary.total_tokens),
      upstreamErrors: asNumber(summary.total_upstream_errors),
      averageDurationMs: asNumber(summary.avg_duration_ms),
      standardCost: asNumber(summary.total_standard_cost),
    },
    models: Array.isArray(stats.models) ? stats.models
      .filter((entry) => typeof entry.model === 'string' && entry.model)
      .map((entry) => {
        const cached = asNumber(entry.cache_read_tokens);
        const fresh = asNumber(entry.input_tokens);
        const cacheWrite = asNumber(entry.cache_creation_tokens);
        const totalInput = cached + fresh + cacheWrite;
        return {
          id: entry.model,
          requests: asNumber(entry.requests),
          tokens: asNumber(entry.total_tokens),
          standardCost: asNumber(entry.cost),
          cacheHitRate: cached !== null && fresh !== null && cacheWrite !== null && totalInput > 0
            ? cached / totalInput : null,
        };
      })
      .sort((a, b) => (b.requests ?? 0) - (a.requests ?? 0)) : [],
  };
}

async function updateCache(cache, read, force, ttl = CACHE_MS) {
  if (cache.inFlight) return cache.inFlight;
  const elapsed = Date.now() - (cache.lastAttemptAt ?? 0);
  const interval = force && cache.error ? 0 : (force || cache.error ? RETRY_MS : ttl);
  if (elapsed < interval) return;

  cache.inFlight = (async () => {
    try {
      cache.data = await read();
      cache.error = null;
    } catch (error) {
      cache.error = error instanceof HttpError ? error : new HttpError(502, 'Sub2API 暂时不可用');
    } finally {
      cache.lastAttemptAt = Date.now();
      cache.inFlight = null;
    }
  })();
  return cache.inFlight;
}

function getAccountCaches(id) {
  if (!accountDetails.has(id)) {
    accountDetails.set(id, { quota: {}, today: {}, models: {}, history: {} });
  }
  return accountDetails.get(id);
}

function accountSummary(account, now) {
  const { weeklyUsed, weeklyResetAt, weeklyUpdatedAt, ...summary } = account;
  const quota = accountDetails.get(account.id)?.quota.data;
  const live = quota?.windows.find(({ id }) => id === '7d');
  const saved = quotaHistory.latest(account.id, '7d');
  const snapshots = [
    { t: Date.parse(quota?.fetchedAt), remainingPercent: live?.usedPercent == null ? null : 100 - live.usedPercent, resetAt: live?.resetAt },
    { t: Date.parse(weeklyUpdatedAt), remainingPercent: weeklyUsed == null ? null : Math.max(0, 100 - weeklyUsed), resetAt: weeklyResetAt },
    saved,
  ];
  const newest = snapshots.filter((snapshot) => snapshot &&
    Number.isFinite(snapshot.t) && snapshot.t <= now + 60_000 &&
    Number.isFinite(snapshot.remainingPercent) &&
    (!snapshot.resetAt || Date.parse(snapshot.resetAt) > now))
    .sort((a, b) => b.t - a.t)[0];
  return {
    ...summary,
    email: quota?.email || summary.email,
    weeklyRemaining: newest?.remainingPercent ?? null,
    weeklyFetchedAt: newest ? new Date(newest.t).toISOString() : null,
  };
}

export function startCodexQuotaSampling() {
  let running = false;
  let stopped = false;
  async function sample() {
    if (running || stopped) return;
    running = true;
    try {
      const list = accountCache;
      await updateCache(list, readAccounts, false);
      if (list.error) return;
      for (const account of list.data) {
        if (stopped || list !== accountCache) break;
        const caches = getAccountCaches(account.id);
        await updateCache(caches.quota, () => readQuota(account.id), false);
        if (stopped || list !== accountCache) break;
        await updateCache(caches.today, () => readToday(account.id), false);
      }
      if (!stopped && list === accountCache) {
        scheduleCodexAutoWeeklyWakeups();
      }
    } finally {
      running = false;
    }
  }
  void sample();
  const timer = setInterval(sample, CODEX_SAMPLE_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    cancelAllCodexAutoWakeupTimers();
  };
}

export async function getCodexUsage({ accountId, force = false, detail = false } = {}) {
  const list = accountCache;
  await updateCache(list, readAccounts, force);
  const accounts = list.data;
  if (!accounts) throw list.error;
  const account = accounts.find(({ id }) => id === accountId) || accounts[0];
  const listError = list.error?.message || null;
  if (!account) return { accounts, activeAccountId: null, listError };

  const { quota, today, models, history } = getAccountCaches(account.id);
  const cooldownRemainingSec = force && !quota.error && quota.lastAttemptAt
    ? Math.max(0, Math.ceil((RETRY_MS - (Date.now() - quota.lastAttemptAt)) / 1_000))
    : 0;
  const forceRefresh = force && cooldownRemainingSec === 0;
  const jobs = [
    updateCache(quota, () => readQuota(account.id), forceRefresh),
    updateCache(today, () => readToday(account.id), forceRefresh),
  ];
  if (detail) {
    jobs.push(
      updateCache(models, () => readModels(account.id), forceRefresh, MODEL_CACHE_MS),
      updateCache(history, () => readHistory(account.id), forceRefresh),
    );
  }
  await Promise.all(jobs);
  const now = Date.now();
  const quotaTrend = quotaHistory.details(account.id, quota.error ? null : quota.data, now);
  const quotaPredictions = Object.fromEntries(
    quotaTrend.windows.map(({ id, burnPctPerHour, etaMinutes, willExhaustBeforeReset, exhausted }) => [
      id, { burnPctPerHour, etaMinutes, willExhaustBeforeReset, exhausted },
    ]),
  );
  const key = codexAccountKey(account, account.id);
  const resetPendingReason = detail ? reconcileReset(account.id, quota.error ? null : quota.data) : null;
  return {
    accounts: accounts.map((entry) => accountSummary(entry, now)),
    activeAccountId: account.id,
    ...quota.data,
    quotaPredictions,
    wakeup: codexWakeupStore.getAccountStatus(key),
    wakeupConfig: codexWakeupStore.getConfig(),
    today: today.data || null,
    modelCount: models.data?.length ?? null,
    ...(detail ? {
      models: models.data || null,
      stats: history.data || null,
      quotaHistory: quotaTrend,
      resetPending: Boolean(resetPendingReason),
      resetPendingReason,
    } : {}),
    todayError: today.error?.message || null,
    modelsError: models.error?.message || null,
    statsError: detail ? history.error?.message || null : null,
    listError,
    stale: Boolean(quota.error && quota.data),
    error: quota.error?.message || null,
    cooldownRemainingSec,
  };
}

export function invalidateCodexAccounts() {
  accountCache = {};
}

function invalidateCodexQuota(accountId) {
  const caches = accountDetails.get(accountId);
  if (caches) caches.quota = {};
}

export async function resetCodexQuota(body) {
  const { accountId, expectedCredits } = body || {};
  if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId) ||
      !Number.isSafeInteger(expectedCredits) || expectedCredits < 1) {
    throw new HttpError(400, '请刷新额度后确认要重置的账号及剩余次数');
  }
  if (resetsInFlight.has(accountId)) throw new HttpError(409, '此账号正在重置，请等待结果');
  if (!resetStates) throw new HttpError(503, '暂时无法读取额度重置记录');
  if (resetStates.get(accountId)?.confirmed === false) {
    throw new HttpError(409, '上次重置结果未知，已暂停此账号的重置，请在 Sub2API 核对');
  }

  resetsInFlight.add(accountId);
  try {
    const before = await readQuota(accountId);
    if (pendingResetReason(accountId, before)) {
      throw new HttpError(409, '上次重置的剩余次数仍在核对，请查看同步结果');
    }
    if (before.resetCredits !== expectedCredits || !(Date.parse(before.fetchedAt) > Date.now() - RESET_FRESH_MS)) {
      throw new HttpError(409, '重置次数已变化或未同步，请刷新后重新确认');
    }
    // Sub2API timestamps its quota snapshots in whole seconds.
    const state = { credits: before.resetCredits, startedAt: Math.floor(Date.now() / 1000) * 1000, confirmed: false };
    try {
      saveResetState(accountId, state);
    } catch {
      throw new HttpError(503, '暂时无法保存额度重置记录');
    }

    let result;
    try {
      result = await sub2apiRequest(
        `/admin/openai/accounts/${accountId}/reset-quota`, '暂时无法确认重置结果',
        { method: 'POST', timeoutMs: RESET_TIMEOUT_MS },
      );
    } catch (error) {
      if (error?.upstreamStatus >= 400 && error?.upstreamStatus < 500) {
        try {
          saveResetState(accountId, null);
        } catch {
          console.warn('[Codex quota] Could not clear rejected reset record');
        }
        if (error.upstreamStatus === 401 || error.upstreamStatus === 403) {
          throw new HttpError(502, 'Sub2API 额度凭据失效或权限不足');
        }
        throw new HttpError(error.upstreamStatus, 'Sub2API 拒绝了本次额度重置，未消耗重置次数');
      }
      return { accountId, outcome: 'pending' };
    }

    try {
      saveResetState(accountId, { ...state, confirmed: true });
    } catch {
      resetStates.set(accountId, { ...state, confirmed: true });
      console.warn('[Codex quota] Could not record the confirmed reset');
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
    resetsInFlight.delete(accountId);
    invalidateCodexAccounts();
    invalidateCodexQuota(accountId);
  }
}

export async function acknowledgeCodexReset(body) {
  const { accountId } = body || {};
  if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId)) {
    throw new HttpError(400, '需要指定要解除暂停的账号');
  }
  if (resetsInFlight.has(accountId)) {
    throw new HttpError(409, '此账号正在重置，请等待结果');
  }
  if (!resetStates) {
    throw new HttpError(503, '暂时无法读取额度重置记录');
  }
  if (resetStates.get(accountId)?.confirmed !== false) {
    return { accountId, cleared: false };
  }
  try {
    saveResetState(accountId, null);
  } catch {
    throw new HttpError(503, '暂时无法更新额度重置记录');
  }
  invalidateCodexAccounts();
  invalidateCodexQuota(accountId);
  return { accountId, cleared: true };
}

export async function setCodexScheduling(body) {
  const { accountId, schedulable } = body || {};
  if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId) || typeof schedulable !== 'boolean') {
    throw new HttpError(400, '需要指定账号和调度状态');
  }
  try {
    await sub2apiRequest(
      `/admin/accounts/${accountId}/schedulable`, '未能确认调度设置，请刷新后核对',
      { method: 'POST', body: { schedulable } },
    );
    return { accountId, schedulable };
  } finally {
    // A timeout may occur after the upstream has applied the change.
    invalidateCodexAccounts();
  }
}

function cancelAllCodexAutoWakeupTimers() {
  for (const timer of codexAutoWakeupTimers.values()) {
    clearTimeout(timer);
  }
  codexAutoWakeupTimers.clear();
}

export async function wakeupCodexAccount({ accountId, trigger = 'manual' } = {}) {
  if (typeof accountId !== 'string' || !/^[1-9]\d*$/.test(accountId)) {
    throw new HttpError(400, '需要指定要触发请求的 Codex 账号');
  }
  if (resetsInFlight.has(accountId)) {
    if (trigger === 'manual') throw new HttpError(409, '此账号正在重置额度，请稍候');
    return { ok: true, succeeded: false, skipped: true };
  }

  if (!Array.isArray(accountCache.data)) {
    await updateCache(accountCache, readAccounts, false);
  }
  if (!accountCache.data && accountCache.error) {
    throw accountCache.error;
  }
  const account = accountCache.data?.find(({ id }) => id === accountId) || null;
  if (!account) {
    if (trigger === 'manual') throw new HttpError(404, `未找到 Codex 账号：${accountId}`);
    return { ok: true, succeeded: false, skipped: true };
  }

  const key = codexAccountKey(account, accountId);
  if (codexWakeupsInFlight.has(accountId) || codexWakeupsInFlight.has(key)) {
    if (trigger === 'manual') throw new HttpError(409, '此账号已有进行中的触发请求，请稍候');
    return { ok: true, succeeded: false, skipped: true };
  }

  if (trigger === 'manual' && config.manualWakeupCooldownMs > 0) {
    const lastTs = manualCodexWakeupAt.get(key) || 0;
    const elapsed = Date.now() - lastTs;
    if (lastTs > 0 && elapsed < config.manualWakeupCooldownMs) {
      return {
        ok: true,
        succeeded: false,
        skipped: true,
        cooldownRemainingSec: Math.ceil((config.manualWakeupCooldownMs - elapsed) / 1000),
        accountId,
        trigger,
        wakeup: codexWakeupStore.getAccountStatus(key),
        wakeupConfig: codexWakeupStore.getConfig(),
      };
    }
  }

  if (
    trigger === 'auto-weekly' &&
    !codexWakeupStore.canAutoTrigger(key, Date.now(), {
      cooldownMs: config.autoWeeklyWakeupCooldownMs,
      retryMs: config.autoWeeklyWakeupRetryMs,
    })
  ) {
    return { ok: true, succeeded: false, skipped: true };
  }

  codexWakeupsInFlight.add(accountId);
  codexWakeupsInFlight.add(key);
  if (trigger === 'manual') {
    manualCodexWakeupAt.set(key, Date.now());
  }

  let modelId = null;
  try {
    const caches = getAccountCaches(accountId);
    if (!Array.isArray(caches.models.data)) {
      await updateCache(caches.models, () => readModels(accountId), false, MODEL_CACHE_MS);
    }
    modelId = selectLightestCodexModel(caches.models.data || []);

    await sub2apiTestAccount(accountId, modelId);

    const record = codexWakeupStore.recordResult(key, {
      ok: true,
      trigger,
      modelLabel: modelId || '默认测试模型',
    });
    invalidateCodexAccounts();
    invalidateCodexQuota(accountId);

    return {
      ok: true,
      succeeded: true,
      skipped: false,
      cooldownRemainingSec: 0,
      accountId,
      modelLabel: record?.lastModel || modelId || '默认测试模型',
      trigger,
      triggeredAt: record?.lastAt || new Date().toISOString(),
      wakeup: record,
      wakeupConfig: codexWakeupStore.getConfig(),
    };
  } catch (error) {
    const msg = String(error?.message || '触发请求失败').slice(0, 240);
    const record = codexWakeupStore.recordResult(key, {
      ok: false,
      trigger,
      modelLabel: modelId,
      error: msg,
    });
    return {
      ok: true,
      succeeded: false,
      skipped: false,
      cooldownRemainingSec: 0,
      accountId,
      error: msg,
      trigger,
      triggeredAt: record?.lastAt || new Date().toISOString(),
      wakeup: record,
      wakeupConfig: codexWakeupStore.getConfig(),
    };
  } finally {
    codexWakeupsInFlight.delete(accountId);
    codexWakeupsInFlight.delete(key);
  }
}

function scheduleCodexAutoWeeklyWakeups() {
  const cfg = codexWakeupStore.getConfig();
  if (!cfg.enabled) {
    cancelAllCodexAutoWakeupTimers();
    return;
  }

  const accounts = Array.isArray(accountCache.data) ? accountCache.data : [];
  const wantedKeys = new Set();
  const seenKeys = new Set();
  const now = Date.now();
  const minDelay = config.autoWeeklyWakeupJitterMinMs;
  const maxDelay = Math.max(minDelay, config.autoWeeklyWakeupJitterMaxMs);

  for (const account of accounts) {
    const key = codexAccountKey(account, account.id);
    if (seenKeys.has(key)) continue;
    const caches = accountDetails.get(account.id);
    const quota = !caches?.quota?.error ? caches?.quota?.data : null;
    const wakeup = codexWakeupStore.getAccountStatus(key);
    if (!quota || !isCodexDoubleFullUnstarted(account, quota, now, wakeup)) continue;
    seenKeys.add(key);

    if (
      !codexWakeupStore.canAutoTrigger(key, now, {
        cooldownMs: config.autoWeeklyWakeupCooldownMs,
        retryMs: config.autoWeeklyWakeupRetryMs,
      })
    ) {
      continue;
    }

    wantedKeys.add(key);
    if (
      codexAutoWakeupTimers.has(key) ||
      codexWakeupsInFlight.has(account.id) ||
      codexWakeupsInFlight.has(key)
    ) {
      continue;
    }

    const delayMs = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
    const targetAccountId = account.id;
    const timer = setTimeout(() => {
      codexAutoWakeupTimers.delete(key);
      if (!codexWakeupStore.getConfig().enabled) return;

      const liveAccount = accountCache.data?.find(({ id }) => id === targetAccountId);
      if (!liveAccount || codexAccountKey(liveAccount, liveAccount.id) !== key) return;
      const liveCaches = accountDetails.get(targetAccountId);
      const liveQuota = !liveCaches?.quota?.error ? liveCaches?.quota?.data : null;
      const liveWakeup = codexWakeupStore.getAccountStatus(key);
      if (!liveQuota || !isCodexDoubleFullUnstarted(liveAccount, liveQuota, Date.now(), liveWakeup)) return;

      wakeupCodexAccount({ accountId: targetAccountId, trigger: 'auto-weekly' }).catch(() => {});
    }, delayMs);
    timer.unref?.();
    codexAutoWakeupTimers.set(key, timer);
  }

  for (const [k, timer] of codexAutoWakeupTimers.entries()) {
    if (!wantedKeys.has(k)) {
      clearTimeout(timer);
      codexAutoWakeupTimers.delete(k);
    }
  }
}

export function updateCodexWakeupConfig({ enabled } = {}) {
  const updated = codexWakeupStore.updateConfig({ enabled });
  scheduleCodexAutoWeeklyWakeups();
  return {
    ok: true,
    wakeupConfig: updated,
  };
}
