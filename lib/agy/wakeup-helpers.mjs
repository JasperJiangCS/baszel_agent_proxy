import { HttpError } from '../config.mjs';
import {
  computeTimerState,
  isDoubleFullPairPending,
  windowDurationMs,
} from '../core/quota-state.mjs';
import { createPooledWakeupStore } from '../core/wakeup-store.mjs';

export const VALID_POOLS = Object.freeze(['gemini', '3p']);
export const WARMUP_PROMPT = 'Reply with OK.';

export function isThirdPartyPoolGroup(group) {
  return group?.name === 'Claude and GPT models' || /claude|gpt/i.test(String(group?.name || ''));
}

export function resolveBucketWindow(bucket) {
  if (bucket?.window === 'weekly' || String(bucket?.id || '').endsWith('-weekly')) return 'weekly';
  if (bucket?.window === '5h' || String(bucket?.id || '').endsWith('-5h')) return '5h';
  return null;
}

export function annotateGroupsWithTimerState(
  groups,
  { fetchedAt = null, now = Date.now(), wakeupByPool = null, getSamples = null } = {}
) {
  if (!Array.isArray(groups)) return [];
  return groups.map((group) => {
    const pool = isThirdPartyPoolGroup(group) ? '3p' : 'gemini';
    const wakeup = wakeupByPool?.[pool] || null;
    const buckets = (Array.isArray(group?.buckets) ? group.buckets : []).map((bucket) => {
      const win = resolveBucketWindow(bucket);
      const bucketId = win ? `${pool}-${win}` : bucket?.id || pool;
      const windowLabel =
        win === 'weekly' ? '每周额度' : win === '5h' ? '5 小时额度' : bucket?.name || '额度';
      const samples = win && typeof getSamples === 'function' ? getSamples(bucketId, windowDurationMs(win)) : null;
      const timerState = computeTimerState({
        remainingFraction: bucket?.remaining_fraction,
        resetAt: bucket?.reset_time,
        windowId: win || bucket?.window || bucket?.id,
        fetchedAt,
        now,
        samples,
        wakeup,
      });
      return { ...bucket, bucketKey: bucketId, windowLabel, timerState };
    });
    return { ...group, poolKey: pool, buckets };
  });
}

export function isBucketResetPending(bucket, fetchedAt = null, { wakeup = null, samples = null, now = Date.now() } = {}) {
  return (
    computeTimerState({
      remainingFraction: bucket?.remaining_fraction,
      resetAt: bucket?.reset_time,
      windowId: resolveBucketWindow(bucket) || bucket?.window || bucket?.id,
      fetchedAt,
      now,
      samples,
      wakeup,
    }) === 'pending'
  );
}

export function findPoolBuckets(groups, pool) {
  const targetIs3p = pool === '3p';
  let fiveHour = null;
  let weekly = null;

  for (const group of Array.isArray(groups) ? groups : []) {
    if (isThirdPartyPoolGroup(group) !== targetIs3p) continue;
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const win = resolveBucketWindow(bucket);
      if (win === '5h' && !fiveHour) fiveHour = bucket;
      if (win === 'weekly' && !weekly) weekly = bucket;
    }
  }
  return { fiveHour, weekly };
}

export function isPoolDoubleFullUnstarted(
  groups,
  pool,
  fetchedAt = null,
  { wakeup = null, getSamples = null, now = Date.now() } = {}
) {
  const annotated = annotateGroupsWithTimerState(groups, {
    fetchedAt,
    now,
    wakeupByPool: wakeup ? { [pool]: wakeup } : null,
    getSamples,
  });
  const { fiveHour, weekly } = findPoolBuckets(annotated, pool);
  return isDoubleFullPairPending(fiveHour, weekly);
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

export function createWakeupStore(stateFile, opts = {}) {
  return createPooledWakeupStore(stateFile, {
    validPools: VALID_POOLS,
    defaultPools: ['gemini'],
    ...opts,
  });
}
