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

export async function apiRequest(path, { method = 'GET', body, onUnauthorized } = {}) {
  const token = getAuthToken();
  if (!token) {
    onUnauthorized?.();
    throw new ApiAuthError();
  }

  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const resp = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });

  if (resp.status === 401) {
    onUnauthorized?.();
    throw new ApiAuthError();
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${resp.status}`);
  }
  return data;
}

export function formatPercent(fraction) {
  const pct = Math.max(0, Math.min(100, (Number(fraction) || 0) * 100));
  let text;
  if (pct >= 99.95) text = '100%';
  else if (pct <= 0.05) text = '0%';
  else text = `${pct.toFixed(1)}%`;
  return { pct, text };
}

export function getBarColor(pct) {
  if (pct >= 50) return 'var(--chart-2, #2eb88a)';
  if (pct >= 20) return 'var(--chart-3, #e88c30)';
  return 'var(--chart-5, #e23670)';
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
  if (hours < 24) {
    return rem > 0 ? `${hours} 小时 ${rem} 分钟` : `${hours} 小时`;
  }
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

export function isBucketResetPending(bucket, fetchedAt = null) {
  const frac = Number(bucket?.remaining_fraction);
  if (!Number.isFinite(frac) || frac < 0.999999) return false;

  if (!bucket?.reset_time) return true;
  const resetMs = Date.parse(bucket.reset_time);
  if (!Number.isFinite(resetMs) || new Date(resetMs).getUTCFullYear() <= 1971) return true;

  const isWeekly =
    bucket?.window === 'weekly' || String(bucket?.id || '').endsWith('-weekly');
  const fullWindowMs = isWeekly ? 7 * 24 * 60 * 60_000 : 5 * 60 * 60_000;
  const parsedFetched = fetchedAt ? Date.parse(fetchedAt) : NaN;
  const refMs = Number.isFinite(parsedFetched) ? parsedFetched : Date.now();

  return resetMs - refMs >= fullWindowMs - 5 * 60_000;
}

export function formatResetTime(resetTime, pct, options = null) {
  if (
    options &&
    typeof options === 'object' &&
    isBucketResetPending(
      {
        remaining_fraction: options.remainingFraction,
        window: options.window,
        reset_time: resetTime,
      },
      options.fetchedAt
    )
  ) {
    return '满额待用 · 尚未开始计时';
  }
  if (!resetTime) {
    return Number(pct) >= 99.9 ? '满额待用 · 尚未开始计时' : '重置时间未知';
  }
  const d = new Date(resetTime);
  if (Number.isNaN(d.getTime())) return '重置时间未知';
  if (d.getUTCFullYear() <= 1971 && pct >= 99.9) return '满额待用 · 尚未开始计时';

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
  else clock = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;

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
  if (bucket?.window === '5h') return '5 小时额度';
  if (bucket?.window === 'weekly') return '每周额度';
  return bucket?.name || '额度';
}

export function isThirdPartyGroup(group) {
  return Boolean(
    group && (group.name === 'Claude and GPT models' || /claude|gpt/i.test(String(group.name || '')))
  );
}

export function getBucketAnalyticsKey(group, bucket) {
  if (bucket?.id && ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'].includes(bucket.id)) {
    return bucket.id;
  }
  const pool = isThirdPartyGroup(group) ? '3p' : 'gemini';
  return `${pool}-${bucket?.window === 'weekly' ? 'weekly' : '5h'}`;
}

export function extractLivePctMap(groups) {
  const out = {};
  for (const g of Array.isArray(groups) ? groups : []) {
    const pool = isThirdPartyGroup(g) ? '3p' : 'gemini';
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const win = b?.window === 'weekly' ? 'weekly' : '5h';
      out[`${pool}-${win}`] = Math.max(0, Math.min(100, (Number(b.remaining_fraction) || 0) * 100));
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
