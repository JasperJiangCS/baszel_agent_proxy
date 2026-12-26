import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { HttpError, config, normalizeEmail, writeFileAtomically } from '../config.mjs';
import { getCachedAgentSummary } from './agents.mjs';
import {
  areProfileTokensIdentical,
  copyProfileAuthCredentials,
  getProfileTokenMtimeMs,
  hasProfileToken,
  readAgySettings,
} from './credentials.mjs';
import { isLoginSubmitting } from './oauth.mjs';
import { annotateGroupsWithTimerState } from './wakeup-helpers.mjs';

export function isTokenMtimeUnchanged(savedMtimeMs, currentMtimeMs) {
  return (
    typeof savedMtimeMs === 'number' &&
    Number.isFinite(savedMtimeMs) &&
    typeof currentMtimeMs === 'number' &&
    Number.isFinite(currentMtimeMs) &&
    Math.abs(currentMtimeMs - savedMtimeMs) < 1
  );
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

/**
 * Owns Antigravity profile snapshots, cache hydration/persistence,
 * email-based deduplication/mirroring, and backup/fast-promotion state transitions.
 */
export class AgySnapshotStore {
  #profileStore;
  #historyStore;
  #wakeupStore;
  #snapshots = new Map();

  constructor({ profileStore, historyStore, wakeupStore }) {
    this.#profileStore = profileStore;
    this.#historyStore = historyStore;
    this.#wakeupStore = wakeupStore;
    this.#loadInitialSnapshots();
  }

  makeSnapshot(profile, patch = {}) {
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
      ...patch,
    };
  }

  makeBaseSnapshot(profile) {
    return this.makeSnapshot(profile);
  }

  get(profileId) {
    return this.#snapshots.get(profileId) || null;
  }

  getOrInit(profile) {
    let snap = this.#snapshots.get(profile.id);
    if (!snap) {
      snap = this.makeBaseSnapshot(profile);
      this.#snapshots.set(profile.id, snap);
    }
    return snap;
  }

  set(profileId, snapshot) {
    this.#snapshots.set(profileId, snapshot);
  }

  delete(profileId) {
    this.#snapshots.delete(profileId);
  }

  hasUsableSnapshot(snap) {
    return Boolean(
      snap &&
        snap.authenticated &&
        (snap.status === 'ok' || snap.status === 'ineligible') &&
        snap.accountEmail &&
        (snap.status === 'ineligible' || (Array.isArray(snap.groups) && snap.groups.length > 0))
    );
  }

  hasAuthenticatedEmail(email) {
    const target = normalizeEmail(email);
    if (!target) return false;
    for (const profile of this.#profileStore.list()) {
      const snap = this.#snapshots.get(profile.id);
      if (snap && snap.authenticated && snap.status !== 'unauthenticated') {
        if (normalizeEmail(snap.accountEmail) === target) return true;
      }
    }
    return false;
  }

  save() {
    const payload = { version: 2, profiles: {} };
    for (const profile of this.#profileStore.list()) {
      const snap = this.#snapshots.get(profile.id);
      if (snap) payload.profiles[profile.id] = snap;
    }
    try {
      writeFileAtomically(config.cacheFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      console.warn('[AGY cache] Could not persist cache.json:', err?.code || err?.message);
    }
  }

  #hydrateFromCache(profile, cached) {
    const base = this.makeBaseSnapshot(profile);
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
    return this.makeSnapshot(profile, {
      authenticated,
      stale: authenticated && !isIneligible,
      status,
      fetchedAt:
        authenticated && typeof cached.fetchedAt === 'string' ? cached.fetchedAt : base.fetchedAt,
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
      description:
        authenticated && typeof cached.description === 'string' ? cached.description : '',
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
        authenticated && typeof cached.tokenMtimeMs === 'number' && Number.isFinite(cached.tokenMtimeMs)
          ? cached.tokenMtimeMs
          : null,
      sharedWithProfileId: null,
    });
  }

  #loadInitialSnapshots() {
    let cachedProfiles = {};
    let migratedV1 = false;
    try {
      if (existsSync(config.cacheFile)) {
        try {
          chmodSync(config.cacheFile, 0o600);
        } catch {
          // Ignore chmod errors if not file owner.
        }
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

    for (const profile of this.#profileStore.list()) {
      this.#snapshots.set(profile.id, this.#hydrateFromCache(profile, cachedProfiles[profile.id]));
    }
    if (migratedV1) this.save();
  }

  resolveSharedSource(profile, allProfiles = this.#profileStore.list()) {
    const snap = this.#snapshots.get(profile.id);
    if (!snap || !snap.authenticated || snap.status === 'unauthenticated') return null;
    const emailKey = normalizeEmail(snap.accountEmail);
    if (!emailKey) return null;

    for (const candidate of allProfiles) {
      if (candidate.id === profile.id) break;
      const candSnap = this.#snapshots.get(candidate.id);
      if (!candSnap || !candSnap.authenticated || candSnap.status === 'unauthenticated') continue;
      if (normalizeEmail(candSnap.accountEmail) === emailKey) {
        return { id: candidate.id, label: candidate.label, isPrimary: Boolean(candidate.isPrimary) };
      }
    }
    return null;
  }

  applyMirroredSnapshot(targetProfile, sourceProfile, sourceSnap) {
    const prevSnap = this.getOrInit(targetProfile);
    const settings = readAgySettings(targetProfile);
    this.#snapshots.set(targetProfile.id, {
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

  canReuseCanonicalSnapshot(profile, prevSnap, freshCanonicalByEmail, now) {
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

  syncMirroredDuplicates(sourceProfile, sourceSnap, inFlight) {
    if (!sourceSnap || !sourceSnap.authenticated) return;
    if (sourceSnap.status !== 'ok' && sourceSnap.status !== 'ineligible') return;
    const emailKey = normalizeEmail(sourceSnap.accountEmail);
    if (!emailKey) return;

    const list = this.#profileStore.list();
    const sourceIdx = list.findIndex((p) => p.id === sourceProfile.id);
    if (sourceIdx === -1) return;

    for (let i = 0; i < sourceIdx; i++) {
      const earlierSnap = this.#snapshots.get(list[i].id);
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
      const targetSnap = this.#snapshots.get(target.id);
      if (!targetSnap || !targetSnap.authenticated || targetSnap.status === 'unauthenticated') continue;
      if (normalizeEmail(targetSnap.accountEmail) !== emailKey) continue;
      if (!hasProfileToken(target)) continue;
      if (!isTokenMtimeUnchanged(targetSnap.tokenMtimeMs, getProfileTokenMtimeMs(target))) continue;
      this.applyMirroredSnapshot(target, sourceProfile, sourceSnap);
    }
  }

  isPrimaryAlreadyBackedUp(primaryProfile, primarySnap) {
    const primaryEmailKey = normalizeEmail(primarySnap?.accountEmail);
    return this.#profileStore.list().some((p) => {
      if (p.isPrimary || !hasProfileToken(p)) return false;
      const pSnap = this.#snapshots.get(p.id);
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
  }

  ensurePrimaryBackedUp(primaryProfile, primarySnap) {
    const primaryHasLiveToken =
      hasProfileToken(primaryProfile) &&
      primarySnap.status !== 'unauthenticated' &&
      primarySnap.errorKind !== 'expired';
    if (!primaryHasLiveToken) return null;
    if (this.isPrimaryAlreadyBackedUp(primaryProfile, primarySnap)) return null;

    const allProfiles = this.#profileStore.list();
    if (allProfiles.length >= config.maxProfiles) {
      throw new HttpError(
        400,
        `当前主号尚未在副 Profile 中备份且已达 ${config.maxProfiles} 个上限，请先删除一个闲置 Profile 再切换`
      );
    }

    const backupProfile = this.#profileStore.create(
      makeBackupProfileLabel(primarySnap.accountEmail, allProfiles)
    );
    const rollback = () => {
      try {
        this.#profileStore.remove(backupProfile.id);
      } catch {
        // Ignore rollback cleanup errors.
      }
      this.#snapshots.delete(backupProfile.id);
    };
    try {
      copyProfileAuthCredentials(primaryProfile, backupProfile);
    } catch (err) {
      rollback();
      throw err;
    }

    const backupSettings = readAgySettings(backupProfile);
    this.#snapshots.set(backupProfile.id, {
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
    return {
      profile: backupProfile,
      payload: this.buildProfilePayload(backupProfile),
      rollback,
    };
  }

  /**
   * Mirrors an already-verified sub-profile snapshot directly onto primary after atomic
   * credential promotion so switching primary completes instantly without spawning `agy` CLI.
   */
  promoteSnapshotFast(sourceProfile, primaryProfile, sourceSnap) {
    const primarySettings = readAgySettings(primaryProfile);
    const primarySnap = {
      ...sourceSnap,
      id: primaryProfile.id,
      label: primaryProfile.label,
      isPrimary: true,
      authenticated: true,
      status: sourceSnap.status,
      stale: false,
      activeModel: primarySettings.activeModel,
      useG1Credits: primarySettings.useG1Credits,
      groups: structuredClone(sourceSnap.groups || []),
      availableModels: structuredClone(sourceSnap.availableModels || []),
      credits: sourceSnap.credits ? structuredClone(sourceSnap.credits) : null,
      tokenMtimeMs: getProfileTokenMtimeMs(primaryProfile),
      sharedWithProfileId: null,
    };
    this.#snapshots.set(primaryProfile.id, primarySnap);
    this.applyMirroredSnapshot(sourceProfile, primaryProfile, primarySnap);
    const updatedSourceSnap = this.#snapshots.get(sourceProfile.id);
    if (updatedSourceSnap) {
      updatedSourceSnap.lastVerifiedAt = primarySnap.lastVerifiedAt;
      updatedSourceSnap.tokenMtimeMs = getProfileTokenMtimeMs(sourceProfile);
    }
    return primarySnap;
  }

  buildAnnotatedGroups(snap, now = Date.now()) {
    const wakeupByPool = snap?.accountEmail
      ? this.#wakeupStore.getAccountStatus(snap.accountEmail)
      : {};
    return annotateGroupsWithTimerState(snap?.groups, {
      fetchedAt: snap?.fetchedAt || null,
      now,
      wakeupByPool,
      getSamples: (bucketId, maxAgeMs) =>
        snap?.accountEmail
          ? this.#historyStore.getWindowSamples(snap.accountEmail, bucketId, maxAgeMs, now)
          : null,
    });
  }

  buildProfilePayload(profile, allProfiles = this.#profileStore.list(), { refreshing = false } = {}) {
    const snap = this.getOrInit(profile);
    const settings = readAgySettings(profile);
    const isAuthed = snap.status !== 'unauthenticated' && Boolean(snap.authenticated);
    const groups = isAuthed ? this.buildAnnotatedGroups(snap) : [];
    const analytics =
      isAuthed && snap.accountEmail
        ? this.#historyStore.getAnalytics(snap.groups, snap.accountEmail)
        : null;
    const sharedSource = this.resolveSharedSource(profile, allProfiles);
    const { tokenMtimeMs: _omitTokenMtimeMs, ...publicSnap } = snap;

    return {
      ...publicSnap,
      groups,
      id: profile.id,
      label: profile.label,
      isPrimary: Boolean(profile.isPrimary),
      activeModel: settings.activeModel,
      useG1Credits: settings.useG1Credits,
      refreshing,
      etaSummary: analytics?.mostUrgentEta || null,
      agentSummary: getCachedAgentSummary(profile.id),
      wakeup: snap.accountEmail ? this.#wakeupStore.getAccountStatus(snap.accountEmail) : {},
      sharedWithProfileId: sharedSource?.id || null,
      sharedWithProfileLabel: sharedSource?.label || null,
    };
  }
}
