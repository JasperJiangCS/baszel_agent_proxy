import { HttpError } from '../config.mjs';
import { gatewayVersion } from '../core/gateway-version.mjs';

const list = value => Array.isArray(value) ? value : [];
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const text = value => typeof value === 'string' ? value.trim().slice(0, 128) : '';
const modelId = value => typeof value === 'string' && /^gemini-[a-z0-9._-]{1,64}$/.test(value);
const errorCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(value) ? value : null;
const time = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null;
};

function quotaRows(q) {
  const official = q.source === 'official' && q.provider === 'google-robin';
  return list(q.usageRows).slice(0, 32).filter(Boolean).map(row => {
    const name = text(row.label).normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, ' ');
    const kind = name === 'current usage' ? 'current' : name === 'weekly limit' ? 'weekly' : 'other';
    return {
      kind, label: kind === 'current' ? '当前窗口' : kind === 'weekly' ? '每周额度' : text(row.label) || '其他用量',
      percent: number(row.providerPercent), used: official && row.percentMeaning === 'used',
      refreshAt: official && row.timestampMeaning === 'window_refresh' ? time(row.providerTimestamp) : null,
      observedAt: time(row.observedAt) ?? time(row.updatedAt) ?? time(q.usageUpdatedAt) ?? time(q.updatedAt),
    };
  }).sort((a, b) => {
    const order = { current: 0, weekly: 1, other: 2 };
    return order[a.kind] - order[b.kind];
  });
}

function statusOf(a, now) {
  if (!a.enabled) return 'disabled';
  if ([a.status, a.authenticationStatus].some(s => ['login_required', 'auth_error'].includes(s))) return 'login';
  if (a.routingAllowed === false) return 'excluded';
  if (a.status === 'cooldown' || time(a.cooldownUntil) > now) return 'cooldown';
  if (a.routingEligible === true) return 'ready';
  if (a.status === 'ready' && a.inFlight >= 2) return 'busy';
  return 'unavailable';
}

function modelsOf(a, ready) {
  return Object.entries(a.modelStates ?? {}).filter(([id]) => modelId(id)).slice(0, 32).map(([id, m]) => {
    const stats = a.modelTelemetry?.[id];
    const allowed = a.routingEligibilityByModel?.[id];
    return {
      id, state: text(m?.state), checkedAt: time(m?.checkedAt),
      eligible: typeof allowed === 'boolean' ? allowed : null,
      canTest: ready && a.authenticationStatus === 'signed_in' && allowed === true,
      requests: number(stats?.requests), successes: number(stats?.successes), failures: number(stats?.failures),
      quotaErrors: number(stats?.quotaErrors), retries: number(stats?.retries),
    };
  }).sort((a, b) => (b.requests ?? 0) - (a.requests ?? 0));
}

export function accountSnapshot(raw, now) {
  if (!Array.isArray(raw?.accounts) || raw.accounts.length > 64) throw new HttpError(502, 'Gemini 账号列表无效');
  const ids = new Set();
  const accounts = raw.accounts.map(a => {
    if (typeof a?.id !== 'string' || !/^acc_[\w-]{1,96}$/.test(a.id) || ids.has(a.id)) {
      throw new HttpError(502, 'Gemini 账号标识无效');
    }
    ids.add(a.id);
    const status = statusOf(a, now);
    const q = a.quota ?? {};
    const rows = quotaRows(q);
    return {
      id: a.id, label: text(a.label) || a.id, status, cooldownUntil: time(a.cooldownUntil),
      tier: text(a.subscription?.tier), subscriptionStatus: text(a.subscription?.status),
      terms: text(a.terms?.status), signedIn: a.authenticationStatus === 'signed_in',
      inFlight: number(a.inFlight), requests: number(a.requests), failures: number(a.failures),
      lastUsedAt: time(a.lastUsedAt), lastError: errorCode(a.lastError?.code), lastErrorAt: time(a.lastError?.at),
      quotaStatus: text(q.status), quotaError: errorCode(q.errorCode), rows,
      observedAt: rows.length ? time(q.usageUpdatedAt) ?? time(q.updatedAt) ?? rows[0].observedAt : null,
      lastAttemptAt: time(q.lastAttemptAt), canRefresh: !['disabled', 'login'].includes(status),
      models: modelsOf(a, status === 'ready'),
    };
  });
  return { accounts, ready: accounts.filter(a => a.status === 'ready').length, fetchedAt: now };
}

// /overview includes request traces, sessions, audit events and settings. Keep
// only the counters and a small anonymous strip of recent outcomes for detail.
export function gatewaySnapshot(raw, now) {
  if (!raw?.metrics || !Array.isArray(raw.requests)) throw new HttpError(502, 'Gemini 网关统计无效');
  const m = raw.metrics;
  const c = raw.prefixCache;
  return {
    version: gatewayVersion(raw.version),
    fetchedAt: now, requests: number(m.requests), errors: number(m.errors), successRate: number(m.successRate),
    active: number(m.active), queued: number(m.queued), p50Ms: number(m.p50Ms), p95Ms: number(m.p95Ms),
    quotaFailover: raw.quotaFailoverEnabled === true, autoRecovery: raw.automaticRecoveryEnabled === true,
    cache: c ? { enabled: c.enabled === true, hits: number(c.hits), misses: number(c.misses),
      savedBytes: number(c.savedWireBytes), entries: number(c.entries) } : null,
    recent: raw.requests.filter(r => time(r?.at) && number(r.status)).map(r => ({
      at: time(r.at), status: number(r.status), durationMs: number(r.durationMs),
      model: modelId(r.model) ? r.model : null, error: errorCode(r.errorCode),
    })).sort((a,b) => b.at - a.at).slice(0, 24),
  };
}
