import { HttpError, config, normalizeEmail } from '../config.mjs';
import { WakeupScheduler } from '../core/wakeup-scheduler.mjs';
import {
  clearAgentCache,
  collectAgentsAndConversations,
  ensureAgentSummaryFresh,
} from './agents.mjs';
import {
  beginProfileDelete,
  cleanupProfileTempLogs,
  endProfileDelete,
  fetchAiCredits,
  fetchAvailableModels,
  fetchUsageRaw,
  isProfileBlocked,
  sendWarmupPing,
} from './agy-cli.mjs';
import {
  getProfileTokenMtimeMs,
  hasProfileToken,
  readAgySettings,
  updateAgySettings,
} from './credentials.mjs';
import { cleanupLoginSession, isLoginSubmitting } from './oauth.mjs';
import { classifyAgyError } from './parsers.mjs';
import { createPromoteHandler } from './promote.mjs';
import { AgySnapshotStore } from './snapshot-store.mjs';
import { VALID_POOLS, isPoolDoubleFullUnstarted } from './wakeup-helpers.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createEmptyAnalytics(accountEmail = null) {
  return {
    accountEmail,
    sampleCount24h: 0,
    sampleCount7d: 0,
    series24h: [],
    series7d: [],
    buckets: {},
    mostUrgentEta: null,
  };
}

function registerCanonicalIfEligible(map, profile, snap) {
  if (!snap || !snap.authenticated || (snap.status !== 'ok' && snap.status !== 'ineligible')) return;
  const emailKey = normalizeEmail(snap.accountEmail);
  if (emailKey && !map.has(emailKey)) map.set(emailKey, { profile, snap });
}

/**
 * Coordinates Antigravity multi-profile polling, email-based snapshot mirroring,
 * transactional promotion, settings updates, and low-frequency wakeup scheduling.
 */
export function createAgyService({ profileStore, historyStore, wakeupStore }) {
  const store = new AgySnapshotStore({ profileStore, historyStore, wakeupStore });
  const inFlight = new Map();
  const lastAttemptAt = new Map();
  const lastCompletedAt = new Map();
  const wakeupInFlight = new Map();
  const manualWakeupAt = new Map();
  const scheduler = new WakeupScheduler({
    jitterMinMs: config.autoWeeklyWakeupJitterMinMs,
    jitterMaxMs: config.autoWeeklyWakeupJitterMaxMs,
  });

  let pollTimer = null;
  let pollCyclePromise = null;
  let deferredPollAfterPromote = false;
  let disposed = false;

  const buildPayload = (profile, allProfiles) =>
    store.buildProfilePayload(profile, allProfiles, { refreshing: inFlight.has(profile.id) });

  const buildAllProfilesPayload = () => {
    const list = profileStore.list();
    return list.map((p) => buildPayload(p, list));
  };

  function scheduleNextPoll(delayMs) {
    if (disposed) return;
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pollTimer = setTimeout(() => {
      pollAllProfiles().catch(() => {});
    }, delayMs);
    pollTimer.unref?.();
  }

  async function resetAndRefreshProfile(
    profile,
    { newEmail = null, clearOnUnknownEmail = false, allowWhileLoginSubmitting = false } = {}
  ) {
    const existingFlight = inFlight.get(profile.id);
    if (existingFlight) await existingFlight.catch(() => {});
    const prev = store.getOrInit(profile);
    const prevEmailKey = normalizeEmail(prev.accountEmail);
    const nextEmailKey = normalizeEmail(newEmail);
    const shouldClear = clearOnUnknownEmail
      ? !nextEmailKey || nextEmailKey !== prevEmailKey
      : Boolean(nextEmailKey && prevEmailKey && nextEmailKey !== prevEmailKey);

    store.set(profile.id, {
      ...prev,
      authenticated: true,
      status: 'loading',
      stale: true,
      accountEmail: newEmail || (clearOnUnknownEmail ? null : prev.accountEmail || null),
      groups: shouldClear ? [] : prev.groups,
      availableModels: shouldClear ? [] : prev.availableModels,
      credits: shouldClear ? null : prev.credits,
      errorKind: null,
      lastError: null,
      lastVerifiedAt: null,
      tokenMtimeMs: null,
      sharedWithProfileId: null,
    });
    lastAttemptAt.delete(profile.id);
    lastCompletedAt.delete(profile.id);
    return collectProfileUsage(profile.id, {
      force: true,
      bypassCooldown: true,
      priority: 'high',
      allowWhileLoginSubmitting,
    });
  }

  async function collectProfileUsage(
    profileId,
    { force = false, bypassCooldown = false, priority, allowWhileLoginSubmitting = false } = {}
  ) {
    const cliPriority = priority || (force ? 'high' : 'normal');
    const existingFlight = inFlight.get(profileId);
    if (existingFlight) {
      const result = await existingFlight;
      return { snapshot: result?.snapshot || null, cooldownRemainingSec: 0, coalesced: true };
    }

    const profile = profileStore.require(profileId);
    if (isProfileBlocked(profileId)) {
      if (force) throw new HttpError(409, '该 Profile 正在删除');
      return { snapshot: null, cooldownRemainingSec: 0, coalesced: false, skipped: true };
    }
    if (isLoginSubmitting(profileId) && !allowWhileLoginSubmitting) {
      if (force) throw new HttpError(409, '该账号正在验证登录授权，请稍候再刷新');
      return { snapshot: buildPayload(profile), cooldownRemainingSec: 0, coalesced: false, skipped: true };
    }

    if (force && !bypassCooldown) {
      const lastTs = Math.max(lastAttemptAt.get(profileId) || 0, lastCompletedAt.get(profileId) || 0);
      if (lastTs > 0) {
        const elapsed = Date.now() - lastTs;
        if (elapsed < config.manualCooldownMs) {
          return {
            snapshot: buildPayload(profile),
            cooldownRemainingSec: Math.ceil((config.manualCooldownMs - elapsed) / 1000),
            coalesced: false,
          };
        }
      }
    }

    lastAttemptAt.set(profileId, Date.now());

    const promise = (async () => {
      try {
        const liveProfile = profileStore.get(profileId);
        if (!liveProfile) throw new HttpError(404, `Profile 不存在：${profileId}`);

        const prevSnap = store.getOrInit(liveProfile);
        const usageData = await fetchUsageRaw(liveProfile, { priority: cliPriority });
        if (!profileStore.get(profileId) || isProfileBlocked(profileId)) {
          return { snapshot: null, cooldownRemainingSec: 0, coalesced: false };
        }

        let availableModels = prevSnap.availableModels;
        let modelsFetchedAt = prevSnap.modelsFetchedAt;
        try {
          availableModels = await fetchAvailableModels(liveProfile, { priority: cliPriority });
          modelsFetchedAt = new Date().toISOString();
        } catch {
          // Keep previous availableModels if `agy models` transiently fails.
        }
        if (!profileStore.get(profileId) || isProfileBlocked(profileId)) {
          return { snapshot: null, cooldownRemainingSec: 0, coalesced: false };
        }

        let credits = prevSnap.credits;
        try {
          credits = await fetchAiCredits(liveProfile, { priority: cliPriority });
        } catch {
          // Keep previous credits if `agy /credits` transiently fails.
        }

        if (!profileStore.get(profileId) || isProfileBlocked(profileId)) {
          return { snapshot: null, cooldownRemainingSec: 0, coalesced: false };
        }

        const now = Date.now();
        const accountEmail = usageData.accountEmail || prevSnap.accountEmail || null;
        if (usageData.groups.length > 0) historyStore.record(usageData.groups, accountEmail, now);

        const nextSnap = store.makeSnapshot(liveProfile, {
          authenticated: true,
          status: 'ok',
          stale: false,
          fetchedAt: new Date(now).toISOString(),
          nextRefreshAt: new Date(now + config.pollIntervalMs).toISOString(),
          accountEmail,
          groups: usageData.groups,
          availableModels,
          modelsFetchedAt,
          credits,
          description: usageData.description,
          lastVerifiedAt: new Date(now).toISOString(),
          tokenMtimeMs: getProfileTokenMtimeMs(liveProfile),
        });
        store.set(profileId, nextSnap);
        lastCompletedAt.set(profileId, now);
        store.syncMirroredDuplicates(liveProfile, nextSnap, inFlight);
        store.save();

        collectAgentsAndConversations(liveProfile, {
          fresh: Boolean(force),
          priority: cliPriority,
        }).catch(() => {});
      } catch (err) {
        const liveProfile = profileStore.get(profileId);
        if (liveProfile && !isProfileBlocked(profileId)) {
          const prevSnap = store.getOrInit(liveProfile);
          const settings = readAgySettings(liveProfile);
          const now = Date.now();
          const classified = classifyAgyError(err);

          if (classified.kind === 'unauthenticated') {
            const wasAuthenticated = Boolean(
              prevSnap.authenticated || prevSnap.accountEmail || prevSnap.groups.length > 0
            );
            store.set(
              profileId,
              store.makeSnapshot(liveProfile, {
                authenticated: false,
                status: 'unauthenticated',
                stale: false,
                accountEmail: wasAuthenticated
                  ? err?.accountEmail || prevSnap.accountEmail || null
                  : null,
                errorKind: wasAuthenticated ? 'expired' : null,
                lastError: wasAuthenticated ? '登录凭证已过期或被撤销，请重新授权' : null,
              })
            );
            store.save();
          } else if (classified.kind === 'ineligible_location' || classified.kind === 'ineligible') {
            const nextSnap = store.makeSnapshot(liveProfile, {
              authenticated: true,
              status: 'ineligible',
              stale: false,
              accountEmail: err?.accountEmail || prevSnap.accountEmail || null,
              groups: [],
              errorKind: classified.kind,
              lastError: classified.message,
              nextRefreshAt: new Date(now + config.ineligibleBackoffMs).toISOString(),
              lastVerifiedAt: new Date(now).toISOString(),
              tokenMtimeMs: getProfileTokenMtimeMs(liveProfile),
            });
            store.set(profileId, nextSnap);
            lastCompletedAt.set(profileId, now);
            store.syncMirroredDuplicates(liveProfile, nextSnap, inFlight);
            store.save();
          } else {
            store.set(profileId, {
              ...prevSnap,
              id: liveProfile.id,
              label: liveProfile.label,
              isPrimary: Boolean(liveProfile.isPrimary),
              status: prevSnap.groups.length > 0 ? 'stale' : 'error',
              stale: true,
              activeModel: settings.activeModel,
              useG1Credits: settings.useG1Credits,
              errorKind: classified.kind,
              lastError: classified.message,
              nextRefreshAt: new Date(now + config.retryIntervalMs).toISOString(),
            });
          }
        }
      } finally {
        inFlight.delete(profileId);
      }

      const latestProfile = profileStore.get(profileId);
      return {
        snapshot: latestProfile ? buildPayload(latestProfile) : null,
        cooldownRemainingSec: 0,
        coalesced: false,
      };
    })();

    inFlight.set(profileId, promise);
    return promise;
  }

  function isPoolEligibleForAutoWakeup(profile, pool, emailKey, now) {
    const list = profileStore.list();
    const liveProfile = list.find((p) => p.id === profile.id);
    if (!liveProfile || store.resolveSharedSource(liveProfile, list)) return false;
    const liveSnap = store.get(liveProfile.id);
    if (!liveSnap || !liveSnap.authenticated || liveSnap.status !== 'ok') return false;
    if (normalizeEmail(liveSnap.accountEmail) !== emailKey) return false;
    if (isLoginSubmitting(liveProfile.id)) return false;
    const wakeup = wakeupStore.getPoolRecord(emailKey, pool);
    return isPoolDoubleFullUnstarted(liveSnap.groups, pool, liveSnap.fetchedAt, {
      now,
      wakeup,
      getSamples: (bucketId, maxAgeMs) =>
        historyStore.getWindowSamples(emailKey, bucketId, maxAgeMs, now),
    });
  }

  function scheduleAutoWeeklyWakeups() {
    const cfg = wakeupStore.getConfig();
    if (!cfg.enabled || disposed) {
      scheduler.cancelAll();
      return;
    }

    const list = profileStore.list();
    const now = Date.now();
    const candidates = [];

    for (const profile of list) {
      if (store.resolveSharedSource(profile, list)) continue;
      const snap = store.get(profile.id);
      if (!snap || !snap.authenticated || snap.status !== 'ok' || !snap.accountEmail) continue;
      if (isLoginSubmitting(profile.id)) continue;

      const emailKey = normalizeEmail(snap.accountEmail);
      if (!emailKey) continue;

      for (const pool of cfg.pools) {
        if (!isPoolEligibleForAutoWakeup(profile, pool, emailKey, now)) continue;
        if (
          !wakeupStore.canAutoTrigger(emailKey, pool, now, {
            cooldownMs: config.autoWeeklyWakeupCooldownMs,
            retryMs: config.autoWeeklyWakeupRetryMs,
          })
        ) {
          continue;
        }
        const key = `${emailKey}:${pool}`;
        candidates.push({
          key,
          flightKey: key,
          isEligible: () => {
            const latestCfg = wakeupStore.getConfig();
            return (
              latestCfg.enabled &&
              latestCfg.pools.includes(pool) &&
              !promote.isPromoting() &&
              isPoolEligibleForAutoWakeup(profile, pool, emailKey, Date.now())
            );
          },
          run: () => triggerProfileWakeup(profile.id, { pool, trigger: 'auto-weekly' }),
        });
      }
    }

    scheduler.reconcile({
      enabled: cfg.enabled,
      candidates,
      isInFlight: (c) => wakeupInFlight.has(c.flightKey),
    });
  }

  const promote = createPromoteHandler({
    profileStore,
    store,
    inFlight,
    lastAttemptAt,
    lastCompletedAt,
    collectProfileUsage,
    resetAndRefreshProfile,
    buildPayload,
    buildAllProfilesPayload,
    wakeupStore,
    scheduleAutoWeeklyWakeups,
    onPromoteDone() {
      if (deferredPollAfterPromote && !disposed) {
        deferredPollAfterPromote = false;
        scheduleNextPoll(200);
      }
    },
  });

  async function triggerProfileWakeup(profileId, { pool = 'gemini', trigger = 'manual' } = {}) {
    if (!VALID_POOLS.includes(pool)) {
      throw new HttpError(400, '无效的模型池，仅支持 gemini 或 3p');
    }
    if (promote.isPromoting()) {
      if (trigger === 'manual') promote.assertNotPromoting();
      return { ok: true, succeeded: false, skipped: true };
    }

    const profile = profileStore.require(profileId);
    if (isProfileBlocked(profile.id)) {
      if (trigger === 'manual') throw new HttpError(409, '该 Profile 正在删除');
      return { ok: true, succeeded: false, skipped: true };
    }
    if (isLoginSubmitting(profile.id)) throw new HttpError(409, '该账号正在验证登录授权，请稍候');

    const snap = store.getOrInit(profile);
    if (!snap.authenticated || snap.status === 'unauthenticated') {
      throw new HttpError(400, '该账号尚未登录，无法发起请求');
    }
    if (snap.status === 'ineligible') throw new HttpError(400, '该账号当前受限，无法发起请求');

    const email = snap.accountEmail || null;
    const emailKey = normalizeEmail(email) || profile.id;
    const flightKey = `${emailKey}:${pool}`;

    if (wakeupInFlight.has(flightKey)) {
      if (trigger === 'manual') throw new HttpError(409, '该模型池已有进行中的请求，请稍候');
      return { ok: true, succeeded: false, skipped: true };
    }

    if (trigger === 'manual' && config.manualWakeupCooldownMs > 0) {
      const lastTs = manualWakeupAt.get(flightKey) || 0;
      const elapsed = Date.now() - lastTs;
      if (lastTs > 0 && elapsed < config.manualWakeupCooldownMs) {
        return {
          ok: true,
          succeeded: false,
          skipped: true,
          cooldownRemainingSec: Math.ceil((config.manualWakeupCooldownMs - elapsed) / 1000),
          pool,
          trigger,
          usage: buildPayload(profile),
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      }
    }

    if (
      trigger === 'auto-weekly' &&
      !wakeupStore.canAutoTrigger(emailKey, pool, Date.now(), {
        cooldownMs: config.autoWeeklyWakeupCooldownMs,
        retryMs: config.autoWeeklyWakeupRetryMs,
      })
    ) {
      return { ok: true, succeeded: false, skipped: true };
    }

    const promise = (async () => {
      if (trigger === 'manual') manualWakeupAt.set(flightKey, Date.now());
      try {
        const cliPriority = trigger === 'manual' ? 'high' : 'normal';
        const pingRes = await sendWarmupPing(profile, {
          pool,
          availableModels: snap.availableModels,
          priority: cliPriority,
        });
        clearAgentCache(profile.id);
        const record = wakeupStore.recordResult(email || profile.id, pool, {
          ok: true,
          trigger,
          modelLabel: pingRes.modelLabel,
        });
        const refreshed = await collectProfileUsage(profile.id, {
          force: true,
          bypassCooldown: true,
          priority: cliPriority,
        }).catch(() => {
          const cur = profileStore.get(profile.id);
          return { snapshot: cur ? buildPayload(cur) : null };
        });
        const liveAfter = profileStore.get(profile.id);
        return {
          ok: true,
          succeeded: true,
          skipped: false,
          cooldownRemainingSec: 0,
          pool,
          modelLabel: pingRes.modelLabel,
          trigger,
          triggeredAt: record?.lastAt || new Date().toISOString(),
          wakeup: record,
          usage: refreshed.snapshot || (liveAfter ? buildPayload(liveAfter) : null),
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      } catch (err) {
        clearAgentCache(profile.id);
        const classified = classifyAgyError(err);
        const record = wakeupStore.recordResult(email || profile.id, pool, {
          ok: false,
          trigger,
          modelLabel: null,
          error: classified.message,
        });
        const liveAfter = profileStore.get(profile.id);
        return {
          ok: true,
          succeeded: false,
          skipped: false,
          cooldownRemainingSec: 0,
          pool,
          trigger,
          triggeredAt: record?.lastAt || new Date().toISOString(),
          error: classified.message,
          errorKind: classified.kind,
          wakeup: record,
          usage: liveAfter ? buildPayload(liveAfter) : null,
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      } finally {
        wakeupInFlight.delete(flightKey);
      }
    })();

    wakeupInFlight.set(flightKey, { promise, profileId: profile.id });
    return promise;
  }

  async function pollAllProfiles() {
    if (pollCyclePromise || disposed) return pollCyclePromise;

    pollCyclePromise = (async () => {
      let hadTransientError = false;
      let skippedForPromote = false;
      try {
        const list = profileStore.list();
        const freshCanonicalByEmail = new Map();
        let polledCount = 0;

        for (const profile of list) {
          if (disposed || !profileStore.get(profile.id)) continue;
          if (promote.isPromoting()) {
            skippedForPromote = true;
            break;
          }
          if (isLoginSubmitting(profile.id)) continue;

          const existing = inFlight.get(profile.id);
          if (existing) {
            await existing.catch(() => {});
            const latestAfterFlight = store.get(profile.id);
            if (
              latestAfterFlight &&
              (latestAfterFlight.status === 'stale' || latestAfterFlight.status === 'error')
            ) {
              hadTransientError = true;
            } else {
              registerCanonicalIfEligible(freshCanonicalByEmail, profile, latestAfterFlight);
            }
            continue;
          }

          const prevSnap = store.getOrInit(profile);
          const hasToken = hasProfileToken(profile);
          if (!hasToken && (!profile.isPrimary || prevSnap.groups.length === 0)) {
            const keepExpired = Boolean(prevSnap.errorKind === 'expired' && prevSnap.accountEmail);
            store.set(
              profile.id,
              store.makeSnapshot(profile, {
                authenticated: false,
                status: 'unauthenticated',
                stale: false,
                accountEmail: keepExpired ? prevSnap.accountEmail : null,
                errorKind: keepExpired ? 'expired' : null,
                lastError: keepExpired
                  ? prevSnap.lastError || '登录凭证已过期或被撤销，请重新授权'
                  : null,
              })
            );
            continue;
          }

          const now = Date.now();
          const canonical = hasToken
            ? store.canReuseCanonicalSnapshot(profile, prevSnap, freshCanonicalByEmail, now)
            : null;
          if (canonical) {
            store.applyMirroredSnapshot(profile, canonical.profile, canonical.snap);
            continue;
          }

          const lastDone = lastCompletedAt.get(profile.id) || 0;
          const retryAfterMs = prevSnap.nextRefreshAt ? new Date(prevSnap.nextRefreshAt).getTime() : 0;
          if (
            prevSnap.status === 'ineligible' &&
            ((Number.isFinite(retryAfterMs) && retryAfterMs > now) ||
              (lastDone > 0 && now - lastDone < config.ineligibleBackoffMs))
          ) {
            registerCanonicalIfEligible(freshCanonicalByEmail, profile, prevSnap);
            continue;
          }
          if (prevSnap.status === 'ok' && lastDone > 0 && now - lastDone < config.autoPollFreshMs) {
            registerCanonicalIfEligible(freshCanonicalByEmail, profile, prevSnap);
            continue;
          }

          if (polledCount > 0 && config.profileStaggerMs > 0) await sleep(config.profileStaggerMs);
          if (disposed) break;
          if (promote.isPromoting()) {
            skippedForPromote = true;
            break;
          }
          polledCount++;

          await collectProfileUsage(profile.id, { force: false });
          const latest = store.get(profile.id);
          if (latest && (latest.status === 'stale' || latest.status === 'error')) {
            hadTransientError = true;
          } else {
            registerCanonicalIfEligible(freshCanonicalByEmail, profile, latest);
          }
        }

        if (!disposed) {
          store.save();
          if (skippedForPromote) deferredPollAfterPromote = true;
          else scheduleAutoWeeklyWakeups();
        }
      } finally {
        pollCyclePromise = null;
        scheduleNextPoll(hadTransientError ? config.retryIntervalMs : config.pollIntervalMs);
      }
    })();

    return pollCyclePromise;
  }

  return {
    startPolling() {
      pollAllProfiles().catch(() => {});
    },
    assertNotPromoting: promote.assertNotPromoting,
    dispose() {
      disposed = true;
      scheduler.dispose();
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    },
    hasAuthenticatedEmail: (email) => store.hasAuthenticatedEmail(email),
    getProfileUsagePayload(profile) {
      ensureAgentSummaryFresh(profile);
      return {
        ...buildPayload(profile),
        activeProfileId: profile.id,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
        wakeupConfig: wakeupStore.getConfig(),
      };
    },
    async refreshProfileUsage(profile) {
      promote.assertNotPromoting();
      const result = await collectProfileUsage(profile.id, { force: true });
      return {
        ...result.snapshot,
        activeProfileId: profile.id,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
        wakeupConfig: wakeupStore.getConfig(),
        cooldownRemainingSec: result.cooldownRemainingSec,
        coalesced: Boolean(result.coalesced),
      };
    },
    async getProfileDetails(profile, { fresh = false } = {}) {
      const agents = await collectAgentsAndConversations(profile, { fresh, priority: 'high' });
      const usage = buildPayload(profile);
      const isAuthed =
        usage.status !== 'unauthenticated' &&
        usage.status !== 'ineligible' &&
        Boolean(usage.authenticated);
      const history =
        isAuthed && usage.accountEmail
          ? historyStore.getAnalytics(usage.groups, usage.accountEmail)
          : createEmptyAnalytics(usage.accountEmail || null);
      return {
        profileId: profile.id,
        usage,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
        wakeupConfig: wakeupStore.getConfig(),
        history,
        agents,
      };
    },
    updateProfileSettings(profile, patch) {
      promote.assertNotPromoting();
      const prevSnap = store.getOrInit(profile);
      const updated = updateAgySettings(profile, patch, prevSnap.availableModels);
      store.set(profile.id, {
        ...prevSnap,
        activeModel: updated.activeModel,
        useG1Credits: updated.useG1Credits,
      });
      store.save();
      return {
        ok: true,
        profileId: profile.id,
        activeModel: updated.activeModel,
        useG1Credits: updated.useG1Credits,
        profiles: buildAllProfilesPayload(),
      };
    },
    getKnownEmail(profileId) {
      return store.getOrInit(profileStore.require(profileId)).accountEmail;
    },
    async handlePostLoginRefresh(profile, newEmail) {
      // Allow refresh while oauth.submitLoginCode still holds its submitting lock (prevents 409 deadlock).
      const refreshed = await resetAndRefreshProfile(profile, {
        newEmail,
        clearOnUnknownEmail: true,
        allowWhileLoginSubmitting: true,
      });
      return refreshed.snapshot;
    },
    buildAllProfilesPayload,
    createProfile(rawLabel) {
      const created = profileStore.create(rawLabel);
      store.set(created.id, store.makeSnapshot(created));
      store.save();
      return {
        ok: true,
        profile: buildPayload(created),
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
      };
    },
    renameProfile(rawId, rawLabel) {
      const updated = profileStore.rename(rawId, rawLabel);
      const prev = store.getOrInit(updated);
      store.set(updated.id, { ...prev, label: updated.label });
      store.save();
      return {
        ok: true,
        profile: buildPayload(updated),
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
      };
    },
    async deleteProfile(rawId) {
      promote.assertNotPromoting();
      const target = profileStore.require(rawId);
      if (target.isPrimary || target.id === 'primary') {
        throw new HttpError(400, '主账号 Profile 不可删除');
      }
      if (isLoginSubmitting(target.id)) {
        throw new HttpError(409, '该账号正在验证登录授权，请稍候再删除');
      }
      if (isProfileBlocked(target.id)) {
        throw new HttpError(409, '该 Profile 正在删除');
      }
      beginProfileDelete(target.id);
      try {
        cleanupLoginSession(target.id);
        const pending = [];
        const existingFlight = inFlight.get(target.id);
        if (existingFlight) pending.push(existingFlight.catch(() => {}));
        for (const entry of wakeupInFlight.values()) {
          if (entry?.profileId === target.id && entry.promise) {
            pending.push(entry.promise.catch(() => {}));
          }
        }
        if (pending.length > 0) await Promise.all(pending);

        cleanupProfileTempLogs(target.id);
        clearAgentCache(target.id);
        profileStore.remove(target.id);
        store.delete(target.id);
        lastAttemptAt.delete(target.id);
        lastCompletedAt.delete(target.id);
        inFlight.delete(target.id);
        store.save();
        scheduleAutoWeeklyWakeups();
        return {
          ok: true,
          deletedId: target.id,
          maxProfiles: config.maxProfiles,
          profiles: buildAllProfilesPayload(),
        };
      } finally {
        endProfileDelete(target.id);
      }
    },
    promoteProfileToPrimary: promote.promoteProfileToPrimary,
    triggerProfileWakeup,
    updateWakeupConfig({ enabled, pools }) {
      const updated = wakeupStore.updateConfig({ enabled, pools });
      scheduleAutoWeeklyWakeups();
      return { ok: true, wakeupConfig: updated };
    },
    buildHealthSummary() {
      const allProfiles = profileStore.list();
      const primaryProfile = profileStore.get('primary') || allProfiles[0] || null;
      const primarySnap = primaryProfile ? store.get(primaryProfile.id) : null;
      let authenticatedCount = 0;
      for (const p of allProfiles) {
        const s = store.get(p.id);
        if (s && s.authenticated && s.status !== 'unauthenticated') authenticatedCount++;
      }
      return {
        profileCount: allProfiles.length,
        authenticatedCount,
        status: primarySnap?.status || 'loading',
        stale: Boolean(primarySnap?.stale),
        hasData: Boolean(primarySnap?.groups?.length > 0),
        availableModelCount: Array.isArray(primarySnap?.availableModels)
          ? primarySnap.availableModels.length
          : 0,
        fetchedAt: primarySnap?.fetchedAt || null,
        activeModel: primaryProfile ? readAgySettings(primaryProfile).activeModel : null,
      };
    },
  };
}
