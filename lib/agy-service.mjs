import { existsSync, readFileSync } from 'node:fs';
import {
  clearAgentCache,
  collectAgentsAndConversations,
  ensureAgentSummaryFresh,
  getCachedAgentSummary,
} from './agents.mjs';
import {
  areProfileTokensIdentical,
  classifyAgyError,
  cleanupAllTempLogs,
  copyProfileAuthCredentials,
  fetchAiCredits,
  fetchAvailableModels,
  fetchUsageRaw,
  getProfileTokenMtimeMs,
  hasProfileToken,
  readAgySettings,
  sendWarmupPing,
  updateAgySettings,
} from './agy-cli.mjs';
import { HttpError, config, normalizeEmail, writeFileAtomically } from './config.mjs';
import { cleanupLoginSession, isLoginSubmitting } from './oauth.mjs';
import { VALID_POOLS, isPoolDoubleFullUnstarted } from './wakeup.mjs';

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

function isTokenMtimeUnchanged(savedMtimeMs, currentMtimeMs) {
  return (
    typeof savedMtimeMs === 'number' &&
    Number.isFinite(savedMtimeMs) &&
    typeof currentMtimeMs === 'number' &&
    Number.isFinite(currentMtimeMs) &&
    Math.abs(currentMtimeMs - savedMtimeMs) < 1
  );
}

/**
 * Coordinates Antigravity multi-profile polling, email-based snapshot mirroring,
 * cache persistence, settings updates, and low-frequency wakeup scheduling.
 */
export function createAgyService({ profileStore, historyStore, wakeupStore }) {
  const snapshots = new Map();
  const inFlight = new Map();
  const lastAttemptAt = new Map();
  const lastCompletedAt = new Map();
  const wakeupInFlight = new Map();
  const manualWakeupAt = new Map();
  const autoWakeupTimers = new Map();

  let pollTimer = null;
  let pollCyclePromise = null;
  let promoteInFlight = false;

  async function resetAndRefreshProfile(
    profile,
    { newEmail = null, clearOnUnknownEmail = false } = {}
  ) {
    const existingFlight = inFlight.get(profile.id);
    if (existingFlight) {
      await existingFlight.catch(() => {});
    }
    const prev = getOrInitSnapshot(profile);
    const prevEmailKey = normalizeEmail(prev.accountEmail);
    const nextEmailKey = normalizeEmail(newEmail);
    const shouldClear = clearOnUnknownEmail
      ? !nextEmailKey || nextEmailKey !== prevEmailKey
      : Boolean(nextEmailKey && prevEmailKey && nextEmailKey !== prevEmailKey);

    snapshots.set(profile.id, {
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
    });
  }

  function ensurePrimaryBackedUp(primaryProfile, primarySnap) {
    const primaryHasLiveToken =
      hasProfileToken(primaryProfile) &&
      primarySnap.status !== 'unauthenticated' &&
      primarySnap.errorKind !== 'expired';
    if (!primaryHasLiveToken) return null;

    const primaryEmailKey = normalizeEmail(primarySnap.accountEmail);
    const allProfiles = profileStore.list();
    const alreadyBackedUp = allProfiles.some((p) => {
      if (p.isPrimary || !hasProfileToken(p)) return false;
      const pSnap = snapshots.get(p.id);
      if (
        primaryEmailKey &&
        pSnap?.authenticated &&
        pSnap.status !== 'unauthenticated' &&
        normalizeEmail(pSnap.accountEmail) === primaryEmailKey
      ) {
        return true;
      }
      return areProfileTokensIdentical(primaryProfile, p);
    });
    if (alreadyBackedUp) return null;

    if (allProfiles.length >= config.maxProfiles) {
      throw new HttpError(
        400,
        `当前主号尚未在副 Profile 中备份且已达 ${config.maxProfiles} 个上限，请先删除一个闲置 Profile 再切换`
      );
    }

    const backupProfile = profileStore.create(
      makeBackupProfileLabel(primarySnap.accountEmail, allProfiles)
    );
    try {
      copyProfileAuthCredentials(primaryProfile, backupProfile);
    } catch (err) {
      try {
        profileStore.remove(backupProfile.id);
      } catch {
        // Ignore rollback cleanup errors.
      }
      throw err;
    }

    const backupSettings = readAgySettings(backupProfile);
    snapshots.set(backupProfile.id, {
      ...primarySnap,
      id: backupProfile.id,
      label: backupProfile.label,
      isPrimary: false,
      authenticated: true,
      activeModel: backupSettings.activeModel,
      useG1Credits: backupSettings.useG1Credits,
      groups: structuredClone(primarySnap.groups || []),
      availableModels: structuredClone(primarySnap.availableModels || []),
      credits: primarySnap.credits ? structuredClone(primarySnap.credits) : null,
      tokenMtimeMs: getProfileTokenMtimeMs(backupProfile),
      sharedWithProfileId: null,
    });
    return buildProfilePayload(backupProfile);
  }

  function makeBackupProfileLabel(email, existingProfiles) {
    const used = new Set(existingProfiles.map((p) => p.label));
    const localRaw = normalizeEmail(email).split('@')[0] || '原主号';
    // eslint-disable-next-line no-control-regex -- Strip ASCII control chars for label validation.
    const cleanLocal = localRaw.replace(/[\x00-\x1f\x7f]/g, '').trim() || '原主号';
    const base = `备份·${cleanLocal}`.slice(0, 24);
    if (!used.has(base)) return base;
    for (let i = 2; i < 100; i++) {
      const suffix = `·${i}`;
      const candidate = `${base.slice(0, 24 - suffix.length)}${suffix}`;
      if (!used.has(candidate)) return candidate;
    }
    return `备份·${Date.now()}`.slice(0, 24);
  }

  function makeBaseSnapshot(profile) {
    const settings = readAgySettings(profile);
    const hasToken = hasProfileToken(profile);
    return {
      id: profile.id,
      label: profile.label,
      isPrimary: Boolean(profile.isPrimary),
      authenticated: hasToken,
      status: hasToken ? 'loading' : 'unauthenticated',
      stale: hasToken,
      fetchedAt: null,
      nextRefreshAt: null,
      pollIntervalSec: Math.round(config.pollIntervalMs / 1000),
      activeModel: settings.activeModel,
      useG1Credits: settings.useG1Credits,
      accountEmail: null,
      groups: [],
      availableModels: [],
      modelsFetchedAt: null,
      credits: null,
      description: '',
      errorKind: null,
      lastError: null,
      lastVerifiedAt: null,
      tokenMtimeMs: null,
      sharedWithProfileId: null,
    };
  }

  function hydrateSnapshotFromCache(profile, cached) {
    const base = makeBaseSnapshot(profile);
    if (!cached || typeof cached !== 'object') return base;
    const settings = readAgySettings(profile);
    const groups = Array.isArray(cached.groups) ? cached.groups : [];
    const hasGroups = groups.length > 0;
    const hasToken = hasProfileToken(profile);
    const authenticated =
      hasToken || (Boolean(profile.isPrimary) && hasGroups && cached.authenticated !== false);
    const isIneligible = Boolean(authenticated && cached.status === 'ineligible' && !hasGroups);
    const isExpired = Boolean(!authenticated && cached.errorKind === 'expired');
    const status = !authenticated
      ? 'unauthenticated'
      : isIneligible
        ? 'ineligible'
        : hasGroups
          ? 'stale'
          : 'loading';

    let errorKind = null;
    if (isIneligible) {
      errorKind =
        typeof cached.errorKind === 'string' && cached.errorKind
          ? cached.errorKind
          : /location|country|region/i.test(String(cached.lastError || ''))
            ? 'ineligible_location'
            : 'ineligible';
    } else if (isExpired) {
      errorKind = 'expired';
    }

    const preserveEmail = authenticated || isExpired;

    return {
      ...base,
      ...cached,
      id: profile.id,
      label: profile.label,
      isPrimary: Boolean(profile.isPrimary),
      authenticated,
      stale: authenticated && !isIneligible,
      status,
      pollIntervalSec: Math.round(config.pollIntervalMs / 1000),
      activeModel: settings.activeModel,
      useG1Credits: settings.useG1Credits,
      accountEmail:
        preserveEmail && typeof cached.accountEmail === 'string' ? cached.accountEmail : null,
      groups: authenticated ? groups : [],
      availableModels:
        authenticated && Array.isArray(cached.availableModels) ? cached.availableModels : [],
      modelsFetchedAt:
        authenticated && typeof cached.modelsFetchedAt === 'string' ? cached.modelsFetchedAt : null,
      credits:
        authenticated && cached.credits && typeof cached.credits === 'object' ? cached.credits : null,
      errorKind,
      lastError:
        (isIneligible || isExpired) && typeof cached.lastError === 'string'
          ? cached.lastError
          : base.lastError,
      nextRefreshAt:
        isIneligible && typeof cached.nextRefreshAt === 'string'
          ? cached.nextRefreshAt
          : base.nextRefreshAt,
      lastVerifiedAt:
        authenticated && typeof cached.lastVerifiedAt === 'string' ? cached.lastVerifiedAt : null,
      tokenMtimeMs:
        authenticated &&
        typeof cached.tokenMtimeMs === 'number' &&
        Number.isFinite(cached.tokenMtimeMs)
          ? cached.tokenMtimeMs
          : null,
      sharedWithProfileId: null,
    };
  }

  function saveCacheToDisk() {
    const payload = { version: 2, profiles: {} };
    for (const profile of profileStore.list()) {
      const snap = snapshots.get(profile.id);
      if (snap) payload.profiles[profile.id] = snap;
    }
    try {
      writeFileAtomically(config.cacheFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch {
      // Cache persistence is best-effort.
    }
  }

  function loadInitialSnapshots() {
    let cachedProfiles = {};
    let migratedV1 = false;

    try {
      if (existsSync(config.cacheFile)) {
        const parsed = JSON.parse(readFileSync(config.cacheFile, 'utf8'));
        if (parsed && parsed.version === 2 && parsed.profiles && typeof parsed.profiles === 'object') {
          cachedProfiles = parsed.profiles;
        } else if (parsed && Array.isArray(parsed.groups)) {
          cachedProfiles = { primary: parsed };
          migratedV1 = true;
        }
      }
    } catch {
      // Ignore corrupt cache and start fresh.
    }

    for (const profile of profileStore.list()) {
      snapshots.set(profile.id, hydrateSnapshotFromCache(profile, cachedProfiles[profile.id]));
    }

    if (migratedV1) {
      saveCacheToDisk();
    }
  }

  function getOrInitSnapshot(profile) {
    let snap = snapshots.get(profile.id);
    if (!snap) {
      snap = makeBaseSnapshot(profile);
      snapshots.set(profile.id, snap);
    }
    return snap;
  }

  function resolveSharedSource(profile, allProfiles = profileStore.list()) {
    const snap = snapshots.get(profile.id);
    if (!snap || !snap.authenticated || snap.status === 'unauthenticated') return null;
    const emailKey = normalizeEmail(snap.accountEmail);
    if (!emailKey) return null;

    for (const candidate of allProfiles) {
      if (candidate.id === profile.id) break;
      const candSnap = snapshots.get(candidate.id);
      if (!candSnap || !candSnap.authenticated || candSnap.status === 'unauthenticated') continue;
      if (normalizeEmail(candSnap.accountEmail) === emailKey) {
        return {
          id: candidate.id,
          label: candidate.label,
          isPrimary: Boolean(candidate.isPrimary),
        };
      }
    }
    return null;
  }

  function applyMirroredSnapshot(targetProfile, sourceProfile, sourceSnap) {
    const prevSnap = getOrInitSnapshot(targetProfile);
    const settings = readAgySettings(targetProfile);
    snapshots.set(targetProfile.id, {
      ...prevSnap,
      id: targetProfile.id,
      label: targetProfile.label,
      isPrimary: Boolean(targetProfile.isPrimary),
      authenticated: true,
      status: sourceSnap.status,
      stale: false,
      fetchedAt: sourceSnap.fetchedAt || null,
      nextRefreshAt: sourceSnap.nextRefreshAt || null,
      pollIntervalSec: Math.round(config.pollIntervalMs / 1000),
      activeModel: settings.activeModel,
      useG1Credits: settings.useG1Credits,
      accountEmail: sourceSnap.accountEmail || prevSnap.accountEmail || null,
      groups: structuredClone(sourceSnap.groups || []),
      availableModels: structuredClone(sourceSnap.availableModels || []),
      modelsFetchedAt: sourceSnap.modelsFetchedAt || null,
      credits: sourceSnap.credits ? structuredClone(sourceSnap.credits) : null,
      description: sourceSnap.description || '',
      errorKind: sourceSnap.errorKind || null,
      lastError: sourceSnap.lastError || null,
      lastVerifiedAt: prevSnap.lastVerifiedAt || null,
      tokenMtimeMs:
        typeof prevSnap.tokenMtimeMs === 'number' && Number.isFinite(prevSnap.tokenMtimeMs)
          ? prevSnap.tokenMtimeMs
          : null,
      sharedWithProfileId: sourceProfile.id,
    });
  }

  function registerCanonicalIfEligible(map, profile, snap) {
    if (!snap || !snap.authenticated || (snap.status !== 'ok' && snap.status !== 'ineligible')) {
      return;
    }
    const emailKey = normalizeEmail(snap.accountEmail);
    if (emailKey && !map.has(emailKey)) {
      map.set(emailKey, { profile, snap });
    }
  }

  function canReuseCanonicalSnapshot(profile, prevSnap, freshCanonicalByEmail, now) {
    if (profile.isPrimary) return null;
    if (!prevSnap || !prevSnap.authenticated || prevSnap.status === 'unauthenticated') return null;
    const emailKey = normalizeEmail(prevSnap.accountEmail);
    if (!emailKey) return null;
    const canonical = freshCanonicalByEmail.get(emailKey);
    if (!canonical || canonical.profile.id === profile.id) return null;
    if (!isTokenMtimeUnchanged(prevSnap.tokenMtimeMs, getProfileTokenMtimeMs(profile))) return null;
    const lastVerifiedMs = prevSnap.lastVerifiedAt ? Date.parse(prevSnap.lastVerifiedAt) : 0;
    if (
      !Number.isFinite(lastVerifiedMs) ||
      lastVerifiedMs <= 0 ||
      now - lastVerifiedMs >= config.dedupVerifyIntervalMs
    ) {
      return null;
    }
    return canonical;
  }

  function syncMirroredDuplicates(sourceProfile, sourceSnap) {
    if (!sourceSnap || !sourceSnap.authenticated) return;
    if (sourceSnap.status !== 'ok' && sourceSnap.status !== 'ineligible') return;
    const emailKey = normalizeEmail(sourceSnap.accountEmail);
    if (!emailKey) return;

    const list = profileStore.list();
    const sourceIdx = list.findIndex((p) => p.id === sourceProfile.id);
    if (sourceIdx === -1) return;

    for (let i = 0; i < sourceIdx; i++) {
      const earlierSnap = snapshots.get(list[i].id);
      if (
        earlierSnap &&
        earlierSnap.authenticated &&
        earlierSnap.status !== 'unauthenticated' &&
        normalizeEmail(earlierSnap.accountEmail) === emailKey
      ) {
        return;
      }
    }

    for (let i = sourceIdx + 1; i < list.length; i++) {
      const target = list[i];
      if (target.isPrimary || inFlight.has(target.id) || isLoginSubmitting(target.id)) continue;
      const targetSnap = snapshots.get(target.id);
      if (!targetSnap || !targetSnap.authenticated || targetSnap.status === 'unauthenticated') continue;
      if (normalizeEmail(targetSnap.accountEmail) !== emailKey) continue;
      if (!hasProfileToken(target)) continue;
      if (!isTokenMtimeUnchanged(targetSnap.tokenMtimeMs, getProfileTokenMtimeMs(target))) continue;
      applyMirroredSnapshot(target, sourceProfile, sourceSnap);
    }
  }

  function buildProfilePayload(profile, allProfiles = profileStore.list()) {
    const snap = getOrInitSnapshot(profile);
    const settings = readAgySettings(profile);
    const isAuthed = snap.status !== 'unauthenticated' && Boolean(snap.authenticated);
    const analytics =
      isAuthed && snap.accountEmail
        ? historyStore.getAnalytics(snap.groups, snap.accountEmail)
        : null;
    const sharedSource = resolveSharedSource(profile, allProfiles);
    const { tokenMtimeMs: _omitTokenMtimeMs, ...publicSnap } = snap;

    return {
      ...publicSnap,
      id: profile.id,
      label: profile.label,
      isPrimary: Boolean(profile.isPrimary),
      activeModel: settings.activeModel,
      useG1Credits: settings.useG1Credits,
      refreshing: inFlight.has(profile.id),
      etaSummary: analytics?.mostUrgentEta || null,
      agentSummary: getCachedAgentSummary(profile.id),
      wakeup: snap.accountEmail ? wakeupStore.getAccountStatus(snap.accountEmail) : {},
      sharedWithProfileId: sharedSource?.id || null,
      sharedWithProfileLabel: sharedSource?.label || null,
    };
  }

  function buildAllProfilesPayload() {
    const list = profileStore.list();
    return list.map((p) => buildProfilePayload(p, list));
  }

  function scheduleNextPoll(delayMs) {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    pollTimer = setTimeout(() => {
      pollAllProfiles().catch(() => {});
    }, delayMs);
    pollTimer.unref?.();
  }

  async function collectProfileUsage(
    profileId,
    { force = false, bypassCooldown = false, priority } = {}
  ) {
    const cliPriority = priority || (force ? 'high' : 'normal');
    const existingFlight = inFlight.get(profileId);
    if (existingFlight) {
      const result = await existingFlight;
      return {
        snapshot: result?.snapshot || null,
        cooldownRemainingSec: 0,
        coalesced: true,
      };
    }

    const profile = profileStore.require(profileId);

    if (isLoginSubmitting(profileId)) {
      if (force) {
        throw new HttpError(409, '该账号正在验证登录授权，请稍候再刷新');
      }
      return {
        snapshot: buildProfilePayload(profile),
        cooldownRemainingSec: 0,
        coalesced: false,
        skipped: true,
      };
    }

    if (force && !bypassCooldown) {
      const lastTs = Math.max(
        lastAttemptAt.get(profileId) || 0,
        lastCompletedAt.get(profileId) || 0
      );
      if (lastTs > 0) {
        const elapsed = Date.now() - lastTs;
        if (elapsed < config.manualCooldownMs) {
          return {
            snapshot: buildProfilePayload(profile),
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
        if (!liveProfile) {
          throw new HttpError(404, `Profile 不存在：${profileId}`);
        }

        const prevSnap = getOrInitSnapshot(liveProfile);
        const usageData = await fetchUsageRaw(liveProfile, { priority: cliPriority });

        let availableModels = prevSnap.availableModels;
        let modelsFetchedAt = prevSnap.modelsFetchedAt;
        try {
          availableModels = await fetchAvailableModels(liveProfile, { priority: cliPriority });
          modelsFetchedAt = new Date().toISOString();
        } catch {
          // Keep previous availableModels if `agy models` transiently fails.
        }

        let credits = prevSnap.credits;
        try {
          credits = await fetchAiCredits(liveProfile, { priority: cliPriority });
        } catch {
          // Keep previous credits if `agy /credits` transiently fails.
        }

        if (!profileStore.get(profileId)) {
          return { snapshot: null, cooldownRemainingSec: 0, coalesced: false };
        }

        const now = Date.now();
        const accountEmail = usageData.accountEmail || prevSnap.accountEmail || null;
        const settings = readAgySettings(liveProfile);

        if (usageData.groups.length > 0) {
          historyStore.record(usageData.groups, accountEmail, now);
        }

        const nextSnap = {
          id: liveProfile.id,
          label: liveProfile.label,
          isPrimary: Boolean(liveProfile.isPrimary),
          authenticated: true,
          status: 'ok',
          stale: false,
          fetchedAt: new Date(now).toISOString(),
          nextRefreshAt: new Date(now + config.pollIntervalMs).toISOString(),
          pollIntervalSec: Math.round(config.pollIntervalMs / 1000),
          activeModel: settings.activeModel,
          useG1Credits: settings.useG1Credits,
          accountEmail,
          groups: usageData.groups,
          availableModels,
          modelsFetchedAt,
          credits,
          description: usageData.description,
          errorKind: null,
          lastError: null,
          lastVerifiedAt: new Date(now).toISOString(),
          tokenMtimeMs: getProfileTokenMtimeMs(liveProfile),
          sharedWithProfileId: null,
        };
        snapshots.set(profileId, nextSnap);
        lastCompletedAt.set(profileId, now);
        syncMirroredDuplicates(liveProfile, nextSnap);
        saveCacheToDisk();

        collectAgentsAndConversations(liveProfile, {
          fresh: Boolean(force),
          priority: cliPriority,
        }).catch(() => {});
      } catch (err) {
        const liveProfile = profileStore.get(profileId);
        if (liveProfile) {
          const prevSnap = getOrInitSnapshot(liveProfile);
          const settings = readAgySettings(liveProfile);
          const now = Date.now();
          const classified = classifyAgyError(err);

          if (classified.kind === 'unauthenticated') {
            const wasAuthenticated = Boolean(
              prevSnap.authenticated || prevSnap.accountEmail || prevSnap.groups.length > 0
            );
            snapshots.set(profileId, {
              ...makeBaseSnapshot(liveProfile),
              authenticated: false,
              status: 'unauthenticated',
              stale: false,
              accountEmail: wasAuthenticated
                ? err?.accountEmail || prevSnap.accountEmail || null
                : null,
              activeModel: settings.activeModel,
              useG1Credits: settings.useG1Credits,
              errorKind: wasAuthenticated ? 'expired' : null,
              lastError: wasAuthenticated ? '登录凭证已过期或被撤销，请重新授权' : null,
              lastVerifiedAt: null,
              tokenMtimeMs: null,
              sharedWithProfileId: null,
            });
            saveCacheToDisk();
          } else if (
            classified.kind === 'ineligible_location' ||
            classified.kind === 'ineligible'
          ) {
            const nextSnap = {
              ...makeBaseSnapshot(liveProfile),
              id: liveProfile.id,
              label: liveProfile.label,
              isPrimary: Boolean(liveProfile.isPrimary),
              authenticated: true,
              status: 'ineligible',
              stale: false,
              accountEmail: err?.accountEmail || prevSnap.accountEmail || null,
              groups: [],
              activeModel: settings.activeModel,
              useG1Credits: settings.useG1Credits,
              errorKind: classified.kind,
              lastError: classified.message,
              nextRefreshAt: new Date(now + config.ineligibleBackoffMs).toISOString(),
              lastVerifiedAt: new Date(now).toISOString(),
              tokenMtimeMs: getProfileTokenMtimeMs(liveProfile),
              sharedWithProfileId: null,
            };
            snapshots.set(profileId, nextSnap);
            lastCompletedAt.set(profileId, now);
            syncMirroredDuplicates(liveProfile, nextSnap);
            saveCacheToDisk();
          } else {
            snapshots.set(profileId, {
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
        snapshot: latestProfile ? buildProfilePayload(latestProfile) : null,
        cooldownRemainingSec: 0,
        coalesced: false,
      };
    })();

    inFlight.set(profileId, promise);
    return promise;
  }

  function cancelAllAutoWakeupTimers() {
    for (const timer of autoWakeupTimers.values()) {
      clearTimeout(timer);
    }
    autoWakeupTimers.clear();
  }

  async function triggerProfileWakeup(profileId, { pool = 'gemini', trigger = 'manual' } = {}) {
    if (!VALID_POOLS.includes(pool)) {
      throw new HttpError(400, '无效的模型池，仅支持 gemini 或 3p');
    }

    const profile = profileStore.require(profileId);
    if (isLoginSubmitting(profile.id)) {
      throw new HttpError(409, '该账号正在验证登录授权，请稍候');
    }

    const snap = getOrInitSnapshot(profile);
    if (!snap.authenticated || snap.status === 'unauthenticated') {
      throw new HttpError(400, '该账号尚未登录，无法发起请求');
    }
    if (snap.status === 'ineligible') {
      throw new HttpError(400, '该账号当前受限，无法发起请求');
    }

    const email = snap.accountEmail || null;
    const emailKey = normalizeEmail(email) || profile.id;
    const flightKey = `${emailKey}:${pool}`;

    if (wakeupInFlight.has(flightKey)) {
      if (trigger === 'manual') {
        throw new HttpError(409, '该模型池已有进行中的请求，请稍候');
      }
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
          usage: buildProfilePayload(profile),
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
      if (trigger === 'manual') {
        manualWakeupAt.set(flightKey, Date.now());
      }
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
          return { snapshot: cur ? buildProfilePayload(cur) : null };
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
          usage: refreshed.snapshot || (liveAfter ? buildProfilePayload(liveAfter) : null),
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
          usage: liveAfter ? buildProfilePayload(liveAfter) : null,
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      } finally {
        wakeupInFlight.delete(flightKey);
      }
    })();

    wakeupInFlight.set(flightKey, promise);
    return promise;
  }

  function scheduleAutoWeeklyWakeups() {
    const cfg = wakeupStore.getConfig();
    if (!cfg.enabled) {
      cancelAllAutoWakeupTimers();
      return;
    }

    const list = profileStore.list();
    const wantedKeys = new Set();
    const now = Date.now();
    const minDelay = config.autoWeeklyWakeupJitterMinMs;
    const maxDelay = Math.max(minDelay, config.autoWeeklyWakeupJitterMaxMs);

    for (const profile of list) {
      if (resolveSharedSource(profile, list)) continue;
      const snap = snapshots.get(profile.id);
      if (!snap || !snap.authenticated || snap.status !== 'ok' || !snap.accountEmail) continue;
      if (isLoginSubmitting(profile.id)) continue;

      const emailKey = normalizeEmail(snap.accountEmail);
      if (!emailKey) continue;

      for (const pool of cfg.pools) {
        if (!isPoolDoubleFullUnstarted(snap.groups, pool, snap.fetchedAt)) continue;
        const timerKey = `${emailKey}:${pool}`;
        if (
          !wakeupStore.canAutoTrigger(emailKey, pool, now, {
            cooldownMs: config.autoWeeklyWakeupCooldownMs,
            retryMs: config.autoWeeklyWakeupRetryMs,
          })
        ) {
          continue;
        }

        wantedKeys.add(timerKey);
        if (autoWakeupTimers.has(timerKey) || wakeupInFlight.has(timerKey)) continue;

        const delayMs = minDelay + Math.floor(Math.random() * (maxDelay - minDelay + 1));
        const scheduledProfileId = profile.id;
        const timer = setTimeout(() => {
          autoWakeupTimers.delete(timerKey);
          const latestCfg = wakeupStore.getConfig();
          if (!latestCfg.enabled || !latestCfg.pools.includes(pool)) return;

          const currentList = profileStore.list();
          const liveProfile = currentList.find((p) => p.id === scheduledProfileId);
          if (!liveProfile || resolveSharedSource(liveProfile, currentList)) return;

          const liveSnap = snapshots.get(liveProfile.id);
          if (!liveSnap || !liveSnap.authenticated || liveSnap.status !== 'ok') return;
          if (normalizeEmail(liveSnap.accountEmail) !== emailKey) return;
          if (isLoginSubmitting(liveProfile.id)) return;
          if (!isPoolDoubleFullUnstarted(liveSnap.groups, pool, liveSnap.fetchedAt)) return;

          triggerProfileWakeup(liveProfile.id, { pool, trigger: 'auto-weekly' }).catch(() => {});
        }, delayMs);
        timer.unref?.();
        autoWakeupTimers.set(timerKey, timer);
      }
    }

    for (const [key, timer] of autoWakeupTimers.entries()) {
      if (!wantedKeys.has(key)) {
        clearTimeout(timer);
        autoWakeupTimers.delete(key);
      }
    }
  }

  async function pollAllProfiles() {
    if (pollCyclePromise) return pollCyclePromise;

    pollCyclePromise = (async () => {
      let hadTransientError = false;
      try {
        const list = profileStore.list();
        const freshCanonicalByEmail = new Map();
        let polledCount = 0;

        for (const profile of list) {
          if (!profileStore.get(profile.id)) continue;
          if (isLoginSubmitting(profile.id)) continue;

          const existing = inFlight.get(profile.id);
          if (existing) {
            await existing.catch(() => {});
            const latestAfterFlight = snapshots.get(profile.id);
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

          const prevSnap = getOrInitSnapshot(profile);
          const hasToken = hasProfileToken(profile);
          if (!hasToken && (!profile.isPrimary || prevSnap.groups.length === 0)) {
            const settings = readAgySettings(profile);
            const keepExpired = Boolean(prevSnap.errorKind === 'expired' && prevSnap.accountEmail);
            snapshots.set(profile.id, {
              ...makeBaseSnapshot(profile),
              authenticated: false,
              status: 'unauthenticated',
              stale: false,
              accountEmail: keepExpired ? prevSnap.accountEmail : null,
              activeModel: settings.activeModel,
              useG1Credits: settings.useG1Credits,
              errorKind: keepExpired ? 'expired' : null,
              lastError: keepExpired
                ? prevSnap.lastError || '登录凭证已过期或被撤销，请重新授权'
                : null,
              lastVerifiedAt: null,
              tokenMtimeMs: null,
              sharedWithProfileId: null,
            });
            continue;
          }

          const now = Date.now();
          const canonical = hasToken
            ? canReuseCanonicalSnapshot(profile, prevSnap, freshCanonicalByEmail, now)
            : null;
          if (canonical) {
            applyMirroredSnapshot(profile, canonical.profile, canonical.snap);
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
          if (
            prevSnap.status === 'ok' &&
            lastDone > 0 &&
            now - lastDone < config.autoPollFreshMs
          ) {
            registerCanonicalIfEligible(freshCanonicalByEmail, profile, prevSnap);
            continue;
          }

          if (polledCount > 0 && config.profileStaggerMs > 0) {
            await sleep(config.profileStaggerMs);
          }
          polledCount++;

          await collectProfileUsage(profile.id, { force: false });
          const latest = snapshots.get(profile.id);
          if (latest && (latest.status === 'stale' || latest.status === 'error')) {
            hadTransientError = true;
          } else {
            registerCanonicalIfEligible(freshCanonicalByEmail, profile, latest);
          }
        }

        saveCacheToDisk();
        scheduleAutoWeeklyWakeups();
      } finally {
        pollCyclePromise = null;
        scheduleNextPoll(hadTransientError ? config.retryIntervalMs : config.pollIntervalMs);
      }
    })();

    return pollCyclePromise;
  }

  loadInitialSnapshots();

  return {
    startPolling() {
      pollAllProfiles().catch(() => {});
    },
    shutdown() {
      cancelAllAutoWakeupTimers();
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    },
    getProfileUsagePayload(profile) {
      ensureAgentSummaryFresh(profile);
      return {
        ...buildProfilePayload(profile),
        activeProfileId: profile.id,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
        wakeupConfig: wakeupStore.getConfig(),
      };
    },
    async refreshProfileUsage(profile) {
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
      const usage = buildProfilePayload(profile);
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
      const prevSnap = getOrInitSnapshot(profile);
      const updated = updateAgySettings(profile, patch, prevSnap.availableModels);
      snapshots.set(profile.id, {
        ...prevSnap,
        activeModel: updated.activeModel,
        useG1Credits: updated.useG1Credits,
      });
      saveCacheToDisk();
      return {
        ok: true,
        profileId: profile.id,
        activeModel: updated.activeModel,
        useG1Credits: updated.useG1Credits,
        profiles: buildAllProfilesPayload(),
      };
    },
    getKnownEmail(profileId) {
      const profile = profileStore.require(profileId);
      return getOrInitSnapshot(profile).accountEmail;
    },
    async handlePostLoginRefresh(profile, newEmail) {
      const refreshed = await resetAndRefreshProfile(profile, { newEmail });
      return refreshed.snapshot;
    },
    buildAllProfilesPayload,
    createProfile(rawLabel) {
      const created = profileStore.create(rawLabel);
      snapshots.set(created.id, makeBaseSnapshot(created));
      saveCacheToDisk();
      return {
        ok: true,
        profile: buildProfilePayload(created),
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
      };
    },
    renameProfile(rawId, rawLabel) {
      const updated = profileStore.rename(rawId, rawLabel);
      const prev = getOrInitSnapshot(updated);
      snapshots.set(updated.id, { ...prev, label: updated.label });
      saveCacheToDisk();
      return {
        ok: true,
        profile: buildProfilePayload(updated),
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
      };
    },
    deleteProfile(rawId) {
      const target = profileStore.require(rawId);
      if (target.isPrimary || target.id === 'primary') {
        throw new HttpError(400, '主账号 Profile 不可删除');
      }

      cleanupLoginSession(target.id);
      cleanupAllTempLogs([target]);
      clearAgentCache(target.id);
      profileStore.remove(target.id);
      snapshots.delete(target.id);
      lastAttemptAt.delete(target.id);
      lastCompletedAt.delete(target.id);
      inFlight.delete(target.id);
      saveCacheToDisk();
      scheduleAutoWeeklyWakeups();

      return {
        ok: true,
        deletedId: target.id,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
      };
    },
    async promoteProfileToPrimary(rawSourceId) {
      if (promoteInFlight) {
        throw new HttpError(409, '正在切换主账号，请稍候');
      }
      promoteInFlight = true;
      try {
        const sourceProfile = profileStore.require(rawSourceId);
        if (sourceProfile.isPrimary || sourceProfile.id === 'primary') {
          throw new HttpError(400, '该账号已经是主账号');
        }
        const primaryProfile = profileStore.require('primary');

        if (isLoginSubmitting('primary') || isLoginSubmitting(sourceProfile.id)) {
          throw new HttpError(409, '正在验证 OAuth 登录授权，请稍候再切换');
        }
        if (!hasProfileToken(sourceProfile)) {
          throw new HttpError(400, '该副账号尚未登录，无法设为主号');
        }

        await Promise.all([
          inFlight.get('primary')?.catch(() => {}),
          inFlight.get(sourceProfile.id)?.catch(() => {}),
        ]);

        const liveSource = profileStore.get(sourceProfile.id);
        if (!liveSource) {
          throw new HttpError(404, `未找到 Profile：${sourceProfile.id}`);
        }
        const sourceSnap = getOrInitSnapshot(liveSource);
        if (!hasProfileToken(liveSource) || sourceSnap.status === 'unauthenticated') {
          throw new HttpError(400, '该副账号尚未登录，无法设为主号');
        }

        let primarySnap = getOrInitSnapshot(primaryProfile);
        if (hasProfileToken(primaryProfile) && !primarySnap.accountEmail && primarySnap.errorKind !== 'expired') {
          await collectProfileUsage('primary', { force: false, priority: 'high' }).catch(() => {});
          primarySnap = getOrInitSnapshot(primaryProfile);
        }

        const backupCreated = ensurePrimaryBackedUp(primaryProfile, primarySnap);
        copyProfileAuthCredentials(liveSource, primaryProfile);

        const refreshed = await resetAndRefreshProfile(primaryProfile, {
          newEmail: sourceSnap.accountEmail || null,
          clearOnUnknownEmail: true,
        });

        const freshPrimarySnap = snapshots.get('primary');
        const latestSourceSnap = snapshots.get(liveSource.id);
        const canSyncSource =
          freshPrimarySnap?.authenticated &&
          (freshPrimarySnap.status === 'ok' || freshPrimarySnap.status === 'ineligible') &&
          areProfileTokensIdentical(liveSource, primaryProfile);
        const alreadyMirrored =
          latestSourceSnap?.sharedWithProfileId === 'primary' &&
          normalizeEmail(latestSourceSnap?.accountEmail) ===
            normalizeEmail(freshPrimarySnap?.accountEmail);
        if (canSyncSource && !alreadyMirrored) {
          applyMirroredSnapshot(liveSource, primaryProfile, freshPrimarySnap);
          const updatedSourceSnap = snapshots.get(liveSource.id);
          if (updatedSourceSnap) {
            updatedSourceSnap.lastVerifiedAt = freshPrimarySnap.lastVerifiedAt;
            updatedSourceSnap.tokenMtimeMs = getProfileTokenMtimeMs(liveSource);
          }
        }

        saveCacheToDisk();
        scheduleAutoWeeklyWakeups();

        return {
          ok: true,
          profileId: 'primary',
          sourceProfileId: liveSource.id,
          sourceProfileLabel: liveSource.label,
          backupProfile: backupCreated,
          usage: refreshed.snapshot || buildProfilePayload(primaryProfile),
          maxProfiles: config.maxProfiles,
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      } finally {
        promoteInFlight = false;
      }
    },
    triggerProfileWakeup,
    updateWakeupConfig({ enabled, pools }) {
      const updated = wakeupStore.updateConfig({ enabled, pools });
      scheduleAutoWeeklyWakeups();
      return {
        ok: true,
        wakeupConfig: updated,
      };
    },
    buildHealthSummary() {
      const allProfiles = profileStore.list();
      const primaryProfile = profileStore.get('primary') || allProfiles[0] || null;
      const primarySnap = primaryProfile ? snapshots.get(primaryProfile.id) : null;
      let authenticatedCount = 0;
      for (const p of allProfiles) {
        const s = snapshots.get(p.id);
        if (s && s.authenticated && s.status !== 'unauthenticated') {
          authenticatedCount++;
        }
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
