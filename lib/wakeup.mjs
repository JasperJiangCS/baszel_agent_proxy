import { chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { HttpError, config, normalizeEmail, writeFileAtomically } from './config.mjs';

export const VALID_POOLS = Object.freeze(['gemini', '3p']);
export const WARMUP_PROMPT = 'Reply with OK.';

/**
 * Determine whether a 100%-full bucket is still waiting for its reset timer to start
 * (missing timestamp, Unix epoch placeholder, or sliding fetchedAt + fullWindow placeholder).
 */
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

export function findPoolBuckets(groups, pool) {
  const targetIs3p = pool === '3p';
  let fiveHour = null;
  let weekly = null;

  for (const group of Array.isArray(groups) ? groups : []) {
    const is3p =
      group?.name === 'Claude and GPT models' || /claude|gpt/i.test(String(group?.name || ''));
    if (is3p !== targetIs3p) continue;
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const win =
        bucket?.window === 'weekly' || String(bucket?.id || '').endsWith('-weekly')
          ? 'weekly'
          : bucket?.window === '5h' || String(bucket?.id || '').endsWith('-5h')
            ? '5h'
            : null;
      if (win === '5h' && !fiveHour) fiveHour = bucket;
      if (win === 'weekly' && !weekly) weekly = bucket;
    }
  }

  return { fiveHour, weekly };
}

export function isPoolDoubleFullUnstarted(groups, pool, fetchedAt = null) {
  const { fiveHour, weekly } = findPoolBuckets(groups, pool);
  return Boolean(
    fiveHour &&
      weekly &&
      isBucketResetPending(weekly, fetchedAt) &&
      isBucketResetPending(fiveHour, fetchedAt)
  );
}

function scoreModelForWakeup(model, pool) {
  const text = `${model.id} ${model.label}`.toLowerCase();
  let score = 0;

  if (pool === 'gemini') {
    if (text.includes('orchestrator')) score += 100;
    if (/hydrogen|flash|lite/.test(text)) score += 0;
    else if (text.includes('carbon')) score += 10;
    else if (text.includes('neon')) score += 20;
    else score += 30;
  } else {
    if (/haiku|mini/.test(text)) score += 0;
    else if (/sonnet|gpt/.test(text)) score += 10;
    else if (text.includes('opus')) score += 20;
    else score += 30;
  }

  if (/(?:-low|\(low\))$/i.test(model.id) || /\(low\)/i.test(model.label)) score += 0;
  else if (/(?:-medium|\(medium\))$/i.test(model.id) || /\(medium\)/i.test(model.label)) score += 1;
  else if (/(?:-high|\(high\))$/i.test(model.id) || /\(high\)/i.test(model.label)) score += 2;
  else if (/(?:-xhigh|-max|\(xhigh\)|\(max\))$/i.test(model.id) || /\((?:xhigh|max)\)/i.test(model.label)) score += 3;
  else score += 1.5;

  return score;
}

export function selectLightestPoolModel(pool, availableModels = []) {
  if (!VALID_POOLS.includes(pool)) {
    throw new HttpError(400, '无效的模型池，仅支持 gemini 或 3p');
  }

  const list = Array.isArray(availableModels)
    ? availableModels.filter((m) => m && typeof m.id === 'string' && typeof m.label === 'string')
    : [];

  const candidates = list.filter((m) => {
    const is3p = /^(?:claude|gpt)/i.test(m.id) || /claude|gpt/i.test(m.label);
    if (pool === '3p') return is3p;
    return !is3p && (/^gemini/i.test(m.id) || /gemini|orchestrator/i.test(m.label));
  });

  if (list.length > 0 && candidates.length === 0) {
    throw new HttpError(
      400,
      pool === '3p' ? '当前账号无可用的 Claude & GPT 模型' : '当前账号无可用的 Gemini 模型'
    );
  }

  if (candidates.length === 0) {
    return pool === '3p'
      ? { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' }
      : { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' };
  }

  candidates.sort((a, b) => scoreModelForWakeup(a, pool) - scoreModelForWakeup(b, pool));
  return { id: candidates[0].id, label: candidates[0].label };
}

function sanitizePools(pools, fallback = ['gemini']) {
  if (!Array.isArray(pools)) return [...fallback];
  const unique = new Set();
  for (const item of pools) {
    if (typeof item === 'string' && VALID_POOLS.includes(item)) {
      unique.add(item);
    }
  }
  const ordered = VALID_POOLS.filter((p) => unique.has(p));
  return ordered.length > 0 ? ordered : [...fallback];
}

export function sanitizeWakeupRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const isoOrNull = (v) =>
    typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null;
  return {
    lastStatus: rec.lastStatus === 'ok' ? 'ok' : rec.lastStatus === 'error' ? 'error' : null,
    lastTrigger:
      rec.lastTrigger === 'manual' || rec.lastTrigger === 'auto-weekly' ? rec.lastTrigger : null,
    lastAt: isoOrNull(rec.lastAt),
    lastModel: typeof rec.lastModel === 'string' && rec.lastModel ? rec.lastModel : null,
    lastError: typeof rec.lastError === 'string' && rec.lastError ? rec.lastError.slice(0, 240) : null,
    lastAutoAttemptAt: isoOrNull(rec.lastAutoAttemptAt),
    lastAutoSuccessAt: isoOrNull(rec.lastAutoSuccessAt),
    lastManualAt: isoOrNull(rec.lastManualAt),
  };
}

export function buildWakeupRecord(
  prev,
  { ok, trigger, modelLabel = null, error = null, atMs = Date.now() }
) {
  const iso = new Date(atMs).toISOString();
  return {
    lastStatus: ok ? 'ok' : 'error',
    lastTrigger: trigger === 'auto-weekly' ? 'auto-weekly' : 'manual',
    lastAt: iso,
    lastModel: modelLabel || null,
    lastError: ok ? null : String(error || '请求失败').slice(0, 240),
    lastAutoAttemptAt: trigger === 'auto-weekly' ? iso : prev?.lastAutoAttemptAt || null,
    lastAutoSuccessAt:
      trigger === 'auto-weekly' && ok ? iso : prev?.lastAutoSuccessAt || null,
    lastManualAt: trigger === 'manual' ? iso : prev?.lastManualAt || null,
  };
}

export function canAutoTriggerRecord(
  rec,
  nowMs = Date.now(),
  {
    cooldownMs = config.autoWeeklyWakeupCooldownMs,
    retryMs = config.autoWeeklyWakeupRetryMs,
  } = {}
) {
  if (!rec) return true;
  if (rec.lastAutoSuccessAt) {
    const successMs = Date.parse(rec.lastAutoSuccessAt);
    if (Number.isFinite(successMs) && successMs > 0 && nowMs - successMs < cooldownMs) {
      return false;
    }
  }
  if (rec.lastAutoAttemptAt) {
    const attemptMs = Date.parse(rec.lastAutoAttemptAt);
    if (Number.isFinite(attemptMs) && attemptMs > 0 && nowMs - attemptMs < retryMs) {
      return false;
    }
  }
  return true;
}

export function createWakeupStore(stateFile = config.wakeupStateFile) {
  let state = {
    version: 1,
    config: { enabled: true, pools: ['gemini'] },
    accounts: {},
  };

  function save() {
    writeFileAtomically(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  }

  function load() {
    if (!existsSync(stateFile)) {
      save();
      return;
    }

    try {
      const mode = statSync(stateFile).mode & 0o777;
      if (mode !== 0o600) chmodSync(stateFile, 0o600);
    } catch {
      // Best-effort permission hardening.
    }

    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      const enabled =
        typeof parsed?.config?.enabled === 'boolean' ? parsed.config.enabled : true;
      const pools = sanitizePools(parsed?.config?.pools, ['gemini']);
      const accounts = {};
      if (parsed?.accounts && typeof parsed.accounts === 'object') {
        for (const [rawEmail, entry] of Object.entries(parsed.accounts)) {
          const emailKey = normalizeEmail(rawEmail);
          if (!emailKey || !entry || typeof entry !== 'object') continue;
          const cleaned = {};
          for (const pool of VALID_POOLS) {
            const rec = sanitizeWakeupRecord(entry[pool]);
            if (rec) cleaned[pool] = rec;
          }
          if (Object.keys(cleaned).length > 0) {
            accounts[emailKey] = cleaned;
          }
        }
      }
      state = {
        version: 1,
        config: { enabled, pools },
        accounts,
      };
    } catch {
      save();
    }
  }

  function getConfig() {
    return {
      enabled: Boolean(state.config.enabled),
      pools: [...state.config.pools],
    };
  }

  function updateConfig({ enabled, pools } = {}) {
    let nextEnabled = state.config.enabled;
    let nextPools = state.config.pools;

    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') {
        throw new HttpError(400, 'enabled 必须为布尔值');
      }
      nextEnabled = enabled;
    }

    if (pools !== undefined) {
      if (!Array.isArray(pools)) {
        throw new HttpError(400, 'pools 必须为非空数组');
      }
      const unique = new Set();
      for (const p of pools) {
        if (typeof p !== 'string' || !VALID_POOLS.includes(p)) {
          throw new HttpError(400, '无效的模型池，仅支持 gemini 或 3p');
        }
        unique.add(p);
      }
      if (unique.size === 0) {
        throw new HttpError(400, '至少需启用一个自动激活模型池');
      }
      nextPools = VALID_POOLS.filter((p) => unique.has(p));
    }

    state = {
      ...state,
      config: { enabled: nextEnabled, pools: nextPools },
    };
    save();
    return getConfig();
  }

  function getAccountStatus(email) {
    const emailKey = normalizeEmail(email);
    if (!emailKey || !state.accounts[emailKey]) return {};
    const out = {};
    for (const pool of VALID_POOLS) {
      if (state.accounts[emailKey][pool]) {
        out[pool] = { ...state.accounts[emailKey][pool] };
      }
    }
    return out;
  }

  function getPoolRecord(email, pool) {
    const emailKey = normalizeEmail(email);
    if (!emailKey || !VALID_POOLS.includes(pool)) return null;
    const rec = state.accounts[emailKey]?.[pool];
    return rec ? { ...rec } : null;
  }

  function recordResult(email, pool, result) {
    const emailKey = normalizeEmail(email);
    if (!emailKey || !VALID_POOLS.includes(pool)) return null;
    const nextRec = buildWakeupRecord(state.accounts[emailKey]?.[pool], result);

    if (!state.accounts[emailKey]) {
      state.accounts[emailKey] = {};
    }
    state.accounts[emailKey][pool] = nextRec;
    save();
    return { ...nextRec };
  }

  function canAutoTrigger(email, pool, nowMs = Date.now(), opts = {}) {
    return canAutoTriggerRecord(getPoolRecord(email, pool), nowMs, opts);
  }

  load();

  return {
    getConfig,
    updateConfig,
    getAccountStatus,
    getPoolRecord,
    recordResult,
    canAutoTrigger,
  };
}
