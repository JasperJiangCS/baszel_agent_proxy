let clientAssetVersion = null;
let versionMismatchListener = null;

export function setClientAssetVersion(version) {
  clientAssetVersion = typeof version === 'string' && version.trim() ? version.trim() : null;
}

export function onAssetVersionMismatch(listener) {
  versionMismatchListener = typeof listener === 'function' ? listener : null;
}

export class ApiAuthError extends Error {
  constructor() {
    super('Unauthorized');
    this.isAuthError = true;
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function decodeJwtPayload(token) {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    return JSON.parse(atob(b64 + pad));
  } catch {
    return null;
  }
}

export function getAuthToken() {
  try {
    const raw = localStorage.getItem('pocketbase_auth');
    if (!raw) return null;
    const token = JSON.parse(raw)?.token;
    if (typeof token !== 'string' || !token) return null;
    const payload = decodeJwtPayload(token);
    if (payload && typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
      return null;
    }
    return token;
  } catch {
    return null;
  }
}

export function getAuthRole(authStorageKey = 'pocketbase_auth') {
  if (!getAuthToken()) return null;
  try {
    const raw = localStorage.getItem(authStorageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const role = (parsed?.record ?? parsed?.model)?.role;
    return typeof role === 'string' && role ? role : null;
  } catch {
    return null;
  }
}

export function isBeszelAdmin(authStorageKey = 'pocketbase_auth') {
  return getAuthRole(authStorageKey) === 'admin';
}

export const API_TIMEOUT_MS = Object.freeze({
  read: 30_000,
  sub2apiWrite: 75_000,
  agyRefresh: 120_000,
  agyCompact: 120_000,
  agyAuthStart: 45_000,
  agyAuthSubmit: 150_000,
  agyWakeup: 160_000,
  agyPromote: 120_000,
});

function buildRequestSignal(callerSignal, timeoutMs) {
  const timeoutSignal =
    timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : null;
  if (callerSignal && timeoutSignal) {
    return typeof AbortSignal.any === 'function'
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : callerSignal;
  }
  return callerSignal || timeoutSignal || undefined;
}

export async function apiRequest(
  path,
  { method = 'GET', body, onUnauthorized, signal, timeoutMs = API_TIMEOUT_MS.read } = {}
) {
  const token = getAuthToken();
  if (!token) {
    onUnauthorized?.();
    throw new ApiAuthError();
  }

  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const requestSignal = buildRequestSignal(signal, timeoutMs);
  const resp = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
    ...(requestSignal ? { signal: requestSignal } : {}),
  });

  const serverVersion = resp.headers?.get?.('x-agy-version');
  if (serverVersion && clientAssetVersion && serverVersion !== clientAssetVersion) {
    versionMismatchListener?.(serverVersion);
  }

  if (resp.status === 401) {
    onUnauthorized?.();
    throw new ApiAuthError();
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data?.ok === false) {
    const err = new Error(data?.error || `HTTP ${resp.status}`);
    err.statusCode = resp.status;
    throw err;
  }
  return data;
}

// Use the same rounded reading for text, accessibility, width and threshold
// colors (e.g. 1 - 0.8 would otherwise turn an exact 20% into a red 19.999…).
export function quotaReading(percent, meaning = 'remaining') {
  if (!Number.isFinite(percent)) return { pct: null, text: '—' };
  const value = Math.max(0, percent);
  if (meaning !== 'remaining') {
    // Preserve provider-reported overages in the text; the track ends at 100%.
    const reported = Number(value.toFixed(2));
    return { pct: Math.min(100, reported), text: `${reported}%` };
  }
  const pct = value >= 99.95 ? 100 : value <= 0.05 ? 0 : Number(value.toFixed(1));
  return { pct, text: `${pct === 0 || pct === 100 ? pct : pct.toFixed(1)}%` };
}

export function formatPercent(fraction) {
  return quotaReading(Number.isFinite(fraction) ? fraction * 100 : null);
}

export function quotaTone(remainingPercent) {
  return remainingPercent >= 50 ? 'good' : remainingPercent >= 20 ? 'warn' : 'danger';
}

export function getBarColor(remainingPercent) {
  return `var(--usage-${quotaTone(remainingPercent)}-ink)`;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDurationMinutes(totalMins) {
  if (totalMins === null || totalMins === undefined || !Number.isFinite(Number(totalMins))) {
    return '';
  }
  const m = Math.max(0, Math.round(Number(totalMins)));
  if (m === 0) return '已耗尽';
  if (m < 60) return `${m} 分钟`;
  const hours = Math.floor(m / 60);
  const rem = m % 60;
  if (hours < 24) return rem > 0 ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH > 0 ? `${days} 天 ${remH} 小时` : `${days} 天`;
}

export function formatRelativeTime(isoString) {
  if (!isoString) return '等待首次采集';
  const ms = new Date(isoString).getTime();
  if (Number.isNaN(ms)) return '未知';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 15) return '刚刚更新';
  if (diffSec < 60) return `${diffSec} 秒前更新`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分钟前更新`;
  return `${Math.floor(mins / 60)} 小时前更新`;
}

/**
 * Formats a quota reset timestamp solely from the server-computed SSOT `timerState`.
 * Returns labels without duplicating timer-start heuristics on the client.
 */
export function formatResetTime(resetTime, pct, { timerState = null } = {}) {
  if (timerState === 'pending') return '满额待用 · 尚未开始计时';
  if (timerState === 'expired') return '已到重置时间 · 等待同步';
  if (timerState === 'unknown' || !resetTime) return '重置时间未知';

  const d = new Date(resetTime);
  if (Number.isNaN(d.getTime())) return '重置时间未知';
  if (d.getUTCFullYear() <= 1971) return '重置时间未知';

  const diffMs = d.getTime() - Date.now();
  if (diffMs <= 0) return '即将刷新';

  const totalMins = Math.max(1, Math.round(diffMs / 60_000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;

  let rel = '';
  if (days > 0) rel = `${days} 天 ${hours} 小时后重置`;
  else if (hours > 0) rel = `${hours} 小时 ${mins} 分钟后重置`;
  else rel = `${mins} 分钟后重置`;

  const now = new Date();
  const dateKey = (dt) => `${dt.getFullYear()}-${dt.getMonth()}-${dt.getDate()}`;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');

  let clock;
  if (dateKey(d) === dateKey(now)) clock = `今天 ${hh}:${mm}`;
  else if (dateKey(d) === dateKey(tomorrow)) clock = `明天 ${hh}:${mm}`;
  else {
    clock = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
  }
  return `${rel} · ${clock}`;
}

export function formatTtlText(expiresAt) {
  if (!expiresAt) return '';
  const diffMs = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(diffMs) || diffMs <= 0) return '已过期，请重新生成链接';
  const totalSec = Math.ceil(diffMs / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m} 分 ${s} 秒内有效` : `${s} 秒内有效`;
}

export function formatModelSummary(group) {
  const stripped = String(group?.description || '')
    .replace(/^Models within this group:\s*/i, '')
    .trim();
  if (!stripped) return '';
  return stripped
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && !/^Orchestrator\s*\(/i.test(s))
    .map((s) => s.replace(/^Gemini 4\s+/i, '').replace(/^Claude\s+/i, '').replace(/\s+120B$/i, ''))
    .slice(0, 4)
    .join(' · ');
}

export function formatPoolTitle(name) {
  return name === 'Claude and GPT models' ? 'Claude & GPT' : name || 'Model Pool';
}

export function bucketOrder(bucket) {
  if (bucket?.window === '5h') return 0;
  if (bucket?.window === 'weekly') return 1;
  return 2;
}

export function bucketLabel(bucket) {
  if (typeof bucket?.windowLabel === 'string' && bucket.windowLabel) return bucket.windowLabel;
  if (bucket?.window === '5h') return '5 小时额度';
  if (bucket?.window === 'weekly') return '每周额度';
  return bucket?.name || '额度';
}

export function isThirdPartyGroup(group) {
  if (!group) return false;
  if (group.poolKey === '3p') return true;
  if (group.poolKey === 'gemini') return false;
  return group.name === 'Claude and GPT models' || /claude|gpt/i.test(String(group.name || ''));
}

export function getBucketAnalyticsKey(group, bucket) {
  if (typeof bucket?.bucketKey === 'string' && bucket.bucketKey) return bucket.bucketKey;
  if (bucket?.id && ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].includes(bucket.id)) {
    return bucket.id;
  }
  const pool = isThirdPartyGroup(group) ? '3p' : 'gemini';
  return `${pool}-${bucket?.window === 'weekly' ? 'weekly' : '5h'}`;
}

export function bucketFraction(bucket) {
  const raw = bucket?.remaining_fraction;
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null;
}

export function extractLivePctMap(groups) {
  const out = {};
  for (const g of Array.isArray(groups) ? groups : []) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const value = bucketFraction(b);
      if (value !== null) out[getBucketAnalyticsKey(g, b)] = formatPercent(value).pct;
    }
  }
  return out;
}

export function formatChartAxisTime(ms, range, spanMs) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (range === '24h' || (typeof spanMs === 'number' && spanMs <= 20 * 3600_000)) {
    return `${hh}:${mm}`;
  }
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  if (typeof spanMs === 'number' && spanMs <= 48 * 3600_000) {
    return `${md} ${hh}:${mm}`;
  }
  return md;
}
