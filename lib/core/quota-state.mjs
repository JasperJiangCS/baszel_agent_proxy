const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const RESET_LOCK_JITTER_MS = 5_000;
const MIN_LOCK_SAMPLE_GAP_MS = 60_000;
const WAKEUP_ANCHOR_WINDOW_MS = 15 * 60_000;
const FALLBACK_PENDING_MARGIN_MS = 2 * 60_000;
const FRESH_QUOTA_MAX_AGE_MS = 15 * 60_000;

export function windowDurationMs(windowId) {
  const s = String(windowId || '').toLowerCase();
  if (s === 'weekly' || s === '7d' || s.endsWith('-weekly') || s.endsWith(':7d')) {
    return 7 * DAY_MS;
  }
  return 5 * HOUR_MS;
}

function normalizeUsedPercent({ usedPercent, remainingPercent, remainingFraction }) {
  if (Number.isFinite(usedPercent)) return Math.min(100, Math.max(0, usedPercent));
  if (Number.isFinite(remainingPercent)) return Math.min(100, Math.max(0, 100 - remainingPercent));
  if (Number.isFinite(remainingFraction)) return Math.min(100, Math.max(0, (1 - remainingFraction) * 100));
  return null;
}

function parseValidResetMs(resetAt) {
  if (!resetAt) return null;
  const ms = Date.parse(resetAt);
  if (!Number.isFinite(ms) || ms <= 0 || new Date(ms).getUTCFullYear() <= 1971) return null;
  return ms;
}

function isConfirmedByWakeupAnchor(wakeup, refMs, resetMs, fullWindowMs) {
  if (wakeup?.lastStatus !== 'ok' || !wakeup?.lastAt) return false;
  const wakeMs = Date.parse(wakeup.lastAt);
  if (!Number.isFinite(wakeMs)) return false;
  return (
    wakeMs <= refMs + RESET_LOCK_JITTER_MS &&
    refMs - wakeMs < WAKEUP_ANCHOR_WINDOW_MS &&
    resetMs > refMs &&
    resetMs <= wakeMs + fullWindowMs + 10_000
  );
}

function isConfirmedByLockedSamples(samples, refMs, resetMs, fullWindowMs) {
  if (!Array.isArray(samples) || samples.length === 0) return false;
  for (let i = samples.length - 1; i >= 0; i--) {
    const s = samples[i];
    if (!s || !Number.isFinite(s.t) || s.t > refMs) continue;
    if (refMs - s.t > fullWindowMs) break;
    const prevUsed = normalizeUsedPercent(s);
    if (prevUsed === null || prevUsed > 0.0001) break;
    const prevResetMs = parseValidResetMs(s.resetAt);
    if (prevResetMs === null) break;
    // A real timer locks resetAt within jitter across samples; a sliding idle placeholder advances with refMs.
    if (Math.abs(resetMs - prevResetMs) > RESET_LOCK_JITTER_MS) return false;
    if (refMs - s.t >= MIN_LOCK_SAMPLE_GAP_MS && resetMs < refMs + fullWindowMs - 10_000) {
      return true;
    }
  }
  return false;
}

/**
 * Single Source of Truth for quota window timer state across local Antigravity and Sub2API.
 * Returns: 'pending' | 'active' | 'expired' | 'unknown'.
 */
export function computeTimerState({
  usedPercent,
  remainingPercent,
  remainingFraction,
  resetAt,
  windowId,
  windowMs,
  fetchedAt = null,
  now = Date.now(),
  samples = null,
  wakeup = null,
} = {}) {
  const used = normalizeUsedPercent({ usedPercent, remainingPercent, remainingFraction });
  if (used === null) return 'unknown';

  const resetMs = parseValidResetMs(resetAt);
  const fullWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? windowMs : windowDurationMs(windowId);
  const parsedFetched = fetchedAt ? Date.parse(fetchedAt) : NaN;
  const refMs = Number.isFinite(parsedFetched) ? parsedFetched : now;

  if (used > 0.0001) {
    if (resetMs === null) return 'unknown';
    return resetMs <= now ? 'expired' : 'active';
  }

  // 100% full window.
  if (resetMs === null) return 'pending';
  if (resetMs <= now) return 'expired';

  if (isConfirmedByWakeupAnchor(wakeup, refMs, resetMs, fullWindowMs)) return 'active';
  if (isConfirmedByLockedSamples(samples, refMs, resetMs, fullWindowMs)) return 'active';

  // Fallback when we only have a single sample and no wakeup anchor.
  return resetMs - refMs >= fullWindowMs - FALLBACK_PENDING_MARGIN_MS ? 'pending' : 'active';
}

export function isDoubleFullPairPending(fiveHour, weekly) {
  return Boolean(fiveHour && weekly && fiveHour.timerState === 'pending' && weekly.timerState === 'pending');
}

function isQuotaVisiblyUnblocked(quota, now) {
  if (!quota || !Array.isArray(quota.windows) || quota.windows.length === 0) return false;
  const fetchedMs = Date.parse(quota.fetchedAt);
  if (!Number.isFinite(fetchedMs) || now - fetchedMs > FRESH_QUOTA_MAX_AGE_MS) return false;
  if (quota.rateLimitAllowed === false) return false;
  return quota.windows.every(
    (w) => w && Number.isFinite(w.usedPercent) && w.usedPercent < 99.5
  );
}

/**
 * Single Source of Truth reconciling raw Sub2API account flags with live quota data.
 * Prevents stale `rateLimitUntil` timestamps from misleading badges or blocking wakeup after an early reset.
 */
export function computeEffectiveAccountStatus(account, quota = null, now = Date.now()) {
  if (!account) {
    return {
      code: 'unknown',
      text: '等待账号同步',
      tone: 'muted',
      dot: 'off',
      date: null,
      recovery: null,
      staleRateLimit: false,
      healthyForWakeup: false,
    };
  }

  if (account.status === 'error') {
    return {
      code: 'error',
      text: '账号异常',
      tone: 'danger',
      dot: 'danger',
      date: null,
      recovery: 'error',
      staleRateLimit: false,
      healthyForWakeup: false,
    };
  }

  const expiresMs = Date.parse(account.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= now) {
    return {
      code: 'expired',
      text: '账号已到期',
      tone: 'warn',
      dot: 'warn',
      date: account.expiresAt,
      recovery: null,
      staleRateLimit: false,
      healthyForWakeup: false,
    };
  }

  if (account.status !== 'active') {
    return {
      code: 'inactive',
      text: '未参与调度',
      tone: 'muted',
      dot: 'off',
      date: null,
      recovery: null,
      staleRateLimit: false,
      healthyForWakeup: false,
    };
  }

  const rateLimitMs = Date.parse(account.rateLimitUntil);
  const rawRateLimited = Number.isFinite(rateLimitMs) && rateLimitMs > now;
  const staleRateLimit = rawRateLimited && isQuotaVisiblyUnblocked(quota, now);

  if (rawRateLimited && !staleRateLimit) {
    return {
      code: 'rate-limit',
      text: '限流中',
      tone: 'warn',
      dot: 'warn',
      date: account.rateLimitUntil,
      recovery: 'rate-limit',
      staleRateLimit: false,
      healthyForWakeup: false,
    };
  }

  const pausedMs = Date.parse(account.pausedUntil);
  if (Number.isFinite(pausedMs) && pausedMs > now) {
    return {
      code: 'temporary-pause',
      text: '临时停调',
      tone: 'warn',
      dot: 'warn',
      date: account.pausedUntil,
      recovery: 'temporary-pause',
      staleRateLimit,
      healthyForWakeup: false,
    };
  }

  const overloadMs = Date.parse(account.overloadUntil);
  if (Number.isFinite(overloadMs) && overloadMs > now) {
    return {
      code: 'overload',
      text: '过载中',
      tone: 'warn',
      dot: 'warn',
      date: account.overloadUntil,
      recovery: 'overload',
      staleRateLimit,
      healthyForWakeup: false,
    };
  }

  if (account.schedulable === false) {
    return {
      code: 'paused',
      text: '未参与调度',
      tone: 'muted',
      dot: 'off',
      date: null,
      recovery: staleRateLimit ? 'rate-limit' : null,
      staleRateLimit,
      healthyForWakeup: false,
    };
  }

  return {
    code: 'available',
    text: '可调度',
    tone: 'pro',
    dot: 'ok',
    date: staleRateLimit ? account.rateLimitUntil : null,
    recovery: staleRateLimit ? 'rate-limit' : null,
    staleRateLimit,
    healthyForWakeup: true,
  };
}
