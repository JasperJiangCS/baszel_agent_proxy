import { HttpError, config, normalizeEmail } from '../config.mjs';
import {
  areProfileTokensIdentical,
  captureProfileAuthBundle,
  copyProfileAuthCredentials,
  getProfileTokenMtimeMs,
  hasProfileToken,
  restoreProfileAuthBundle,
} from './credentials.mjs';
import { isLoginSubmitting } from './oauth.mjs';

/**
 * Encapsulates transactional promotion of an isolated sub-profile into `primary`,
 * with automatic primary backup, identical-token short-circuit, fast cached snapshot
 * handoff, and full credential/snapshot rollback on any post-copy failure.
 */
export function createPromoteHandler({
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
  onPromoteDone,
}) {
  let promoteInFlight = false;

  function isPromoting() {
    return promoteInFlight;
  }

  function assertNotPromoting() {
    if (promoteInFlight) throw new HttpError(409, '正在切换主账号，请稍候再操作');
  }

  async function promoteProfileToPrimary(rawSourceId) {
    if (promoteInFlight) throw new HttpError(409, '正在切换主账号，请稍候');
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
      if (!liveSource) throw new HttpError(404, `未找到 Profile：${sourceProfile.id}`);
      const sourceSnap = store.getOrInit(liveSource);
      if (!hasProfileToken(liveSource) || sourceSnap.status === 'unauthenticated') {
        throw new HttpError(400, '该副账号尚未登录，无法设为主号');
      }

      let primarySnap = store.getOrInit(primaryProfile);
      if (
        hasProfileToken(primaryProfile) &&
        !primarySnap.accountEmail &&
        primarySnap.errorKind !== 'expired' &&
        !store.isPrimaryAlreadyBackedUp(primaryProfile, primarySnap)
      ) {
        await collectProfileUsage('primary', { force: false, priority: 'high' }).catch(() => {});
        primarySnap = store.getOrInit(primaryProfile);
      }

      const refreshedSource = profileStore.get(sourceProfile.id);
      if (!refreshedSource) throw new HttpError(404, `未找到 Profile：${sourceProfile.id}`);
      const refreshedSourceSnap = store.getOrInit(refreshedSource);
      if (!hasProfileToken(refreshedSource) || refreshedSourceSnap.status === 'unauthenticated') {
        throw new HttpError(400, '该副账号尚未登录，无法设为主号');
      }

      // Short-circuit if primary already holds the exact same credentials & verified email.
      const primaryEmail = normalizeEmail(primarySnap.accountEmail);
      const sourceEmail = normalizeEmail(refreshedSourceSnap.accountEmail);
      if (
        primaryEmail &&
        sourceEmail &&
        primaryEmail === sourceEmail &&
        areProfileTokensIdentical(refreshedSource, primaryProfile)
      ) {
        return {
          ok: true,
          refreshMode: 'cached',
          profileId: 'primary',
          sourceProfileId: refreshedSource.id,
          sourceProfileLabel: refreshedSource.label,
          backupProfile: null,
          usage: buildPayload(primaryProfile),
          maxProfiles: config.maxProfiles,
          profiles: buildAllProfilesPayload(),
          wakeupConfig: wakeupStore.getConfig(),
        };
      }

      const primaryAuthBundle = captureProfileAuthBundle(primaryProfile);
      const prevPrimarySnap = store.get('primary') ? structuredClone(store.get('primary')) : null;
      const prevSourceSnap = store.get(refreshedSource.id)
        ? structuredClone(store.get(refreshedSource.id))
        : null;
      const prevPrimaryCompleted = lastCompletedAt.get('primary');
      const prevPrimaryAttempt = lastAttemptAt.get('primary');

      const backupResult = store.ensurePrimaryBackedUp(primaryProfile, primarySnap);
      const backupCreated = backupResult?.payload || null;

      let usagePayload;
      let refreshMode = 'cached';
      try {
        copyProfileAuthCredentials(refreshedSource, primaryProfile);

        if (store.hasUsableSnapshot(refreshedSourceSnap)) {
          // Fast-path: reuse verified cached snapshot directly with zero synchronous CLI calls.
          const promotedSnap = store.promoteSnapshotFast(
            refreshedSource,
            primaryProfile,
            refreshedSourceSnap
          );
          const snapAgeMs = promotedSnap.fetchedAt
            ? Date.now() - Date.parse(promotedSnap.fetchedAt)
            : Infinity;
          lastCompletedAt.set(
            'primary',
            Number.isFinite(Date.parse(promotedSnap.fetchedAt))
              ? Date.parse(promotedSnap.fetchedAt)
              : 0
          );
          lastAttemptAt.delete('primary');
          store.save();
          usagePayload = buildPayload(primaryProfile);
          if (promotedSnap.status === 'ok' && snapAgeMs >= config.autoPollFreshMs) {
            void collectProfileUsage('primary', { force: false, priority: 'normal' }).catch(() => {});
          }
        } else {
          refreshMode = 'live';
          const refreshed = await resetAndRefreshProfile(primaryProfile, {
            newEmail: refreshedSourceSnap.accountEmail || null,
            clearOnUnknownEmail: true,
          });
          const freshPrimarySnap = store.get('primary');
          const canSyncSource =
            freshPrimarySnap?.authenticated &&
            (freshPrimarySnap.status === 'ok' || freshPrimarySnap.status === 'ineligible') &&
            areProfileTokensIdentical(refreshedSource, primaryProfile);
          const alreadyMirrored = store.resolveSharedSource(refreshedSource)?.id === 'primary';
          if (canSyncSource && !alreadyMirrored) {
            store.applyMirroredSnapshot(refreshedSource, primaryProfile, freshPrimarySnap);
            const updatedSourceSnap = store.get(refreshedSource.id);
            if (updatedSourceSnap) {
              updatedSourceSnap.lastVerifiedAt = freshPrimarySnap.lastVerifiedAt;
              updatedSourceSnap.tokenMtimeMs = getProfileTokenMtimeMs(refreshedSource);
            }
          }
          store.save();
          usagePayload = refreshed.snapshot || buildPayload(primaryProfile);
        }
      } catch (err) {
        try {
          restoreProfileAuthBundle(primaryProfile, primaryAuthBundle);
        } catch (restoreErr) {
          console.error('[AGY promote] Failed to restore primary credentials on rollback:', restoreErr);
        }
        if (prevPrimarySnap) store.set('primary', prevPrimarySnap);
        if (prevSourceSnap) store.set(refreshedSource.id, prevSourceSnap);
        if (prevPrimaryCompleted !== undefined) lastCompletedAt.set('primary', prevPrimaryCompleted);
        else lastCompletedAt.delete('primary');
        if (prevPrimaryAttempt !== undefined) lastAttemptAt.set('primary', prevPrimaryAttempt);
        else lastAttemptAt.delete('primary');
        backupResult?.rollback();
        store.save();
        throw err;
      }

      scheduleAutoWeeklyWakeups();

      return {
        ok: true,
        refreshMode,
        profileId: 'primary',
        sourceProfileId: refreshedSource.id,
        sourceProfileLabel: refreshedSource.label,
        backupProfile: backupCreated,
        usage: usagePayload,
        maxProfiles: config.maxProfiles,
        profiles: buildAllProfilesPayload(),
        wakeupConfig: wakeupStore.getConfig(),
      };
    } finally {
      promoteInFlight = false;
      onPromoteDone?.();
    }
  }

  return { isPromoting, assertNotPromoting, promoteProfileToPrimary };
}
