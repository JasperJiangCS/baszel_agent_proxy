import { config, normalizeEmail, round4 } from '../config.mjs';
import { createJsonlRetentionStore } from '../core/jsonl-store.mjs';
import { isThirdPartyPoolGroup, resolveBucketWindow } from './wakeup-helpers.mjs';

const BUCKET_SPECS = [
  { bucketId: 'gemini-5h', pool: 'gemini', window: '5h', field: 'g5h', resetField: 'g5hReset', lookbackMs: 2 * 60 * 60_000 },
  { bucketId: 'gemini-weekly', pool: 'gemini', window: 'weekly', field: 'gw', resetField: 'gwReset', lookbackMs: 24 * 60 * 60_000 },
  { bucketId: '3p-5h', pool: '3p', window: '5h', field: 't5h', resetField: 't5hReset', lookbackMs: 2 * 60 * 60_000 },
  { bucketId: '3p-weekly', pool: '3p', window: 'weekly', field: 'tw', resetField: 'twReset', lookbackMs: 24 * 60 * 60_000 },
];

const SPEC_BY_ID = new Map(BUCKET_SPECS.map((s) => [s.bucketId, s]));

export function extractBucketsMap(groups) {
  const map = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    const pool = isThirdPartyPoolGroup(group) ? '3p' : 'gemini';
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const win = resolveBucketWindow(bucket);
      if (!win) continue;
      map.set(`${pool}-${win}`, {
        fraction: round4(bucket.remaining_fraction),
        resetTime: typeof bucket.reset_time === 'string' ? bucket.reset_time : null,
      });
    }
  }
  return map;
}

function downsampleSeries(list, cutoffMs, bucketMs, maxPoints, nowMs) {
  const buckets = new Map();
  for (const s of list) {
    if (!s || typeof s.t !== 'number' || s.t < cutoffMs || s.t > nowMs + 60_000) continue;
    buckets.set(Math.floor(s.t / bucketMs), {
      t: s.t,
      g5h: s.g5h ?? null,
      gw: s.gw ?? null,
      t5h: s.t5h ?? null,
      tw: s.tw ?? null,
    });
  }
  const keys = Array.from(buckets.keys()).sort((a, b) => a - b);
  const out = keys.map((k) => buckets.get(k));
  return out.length > maxPoints ? out.slice(-maxPoints) : out;
}

/**
 * Pure analytics computation over time-series samples (reset-jump immune & account-isolated).
 */
export function computeQuotaAnalytics(samples, currentGroups, accountEmail, nowMs = Date.now()) {
  const normEmail = normalizeEmail(accountEmail) || null;

  const accountSamples = (Array.isArray(samples) ? samples : [])
    .filter((s) => {
      if (!s || typeof s.t !== 'number' || !Number.isFinite(s.t)) return false;
      if (s.t > nowMs + 60_000) return false;
      const sEmail = normalizeEmail(s.email) || null;
      return normEmail ? sEmail === normEmail : sEmail === null;
    })
    .slice()
    .sort((a, b) => a.t - b.t);

  const cutoff24h = nowMs - 24 * 60 * 60_000;
  const cutoff7d = nowMs - 7 * 24 * 60 * 60_000;

  let sampleCount24h = 0;
  let sampleCount7d = 0;
  for (const s of accountSamples) {
    if (s.t >= cutoff24h) sampleCount24h++;
    if (s.t >= cutoff7d) sampleCount7d++;
  }

  const series24h = downsampleSeries(accountSamples, cutoff24h, 20 * 60_000, 72, nowMs);
  const series7d = downsampleSeries(accountSamples, cutoff7d, 2 * 60 * 60_000, 84, nowMs);
  const liveBucketMap = extractBucketsMap(currentGroups);

  const buckets = {};
  const candidates = [];

  for (const spec of BUCKET_SPECS) {
    const live = liveBucketMap.get(spec.bucketId);
    const points = [];
    for (const s of accountSamples) {
      if (s.t >= nowMs - spec.lookbackMs && typeof s[spec.field] === 'number') {
        points.push({ t: s.t, v: s[spec.field] });
      }
    }

    let lastRecorded = null;
    for (let i = accountSamples.length - 1; i >= 0; i--) {
      if (typeof accountSamples[i][spec.field] === 'number') {
        lastRecorded = accountSamples[i];
        break;
      }
    }

    const currentFrac = live?.fraction ?? (lastRecorded ? lastRecorded[spec.field] : null);
    const resetTime = live?.resetTime ?? (lastRecorded ? lastRecorded[spec.resetField] : null);

    if (
      live &&
      typeof live.fraction === 'number' &&
      points.length > 0 &&
      nowMs > points[points.length - 1].t &&
      live.fraction < points[points.length - 1].v - 0.001
    ) {
      points.push({ t: nowMs, v: live.fraction });
    }

    let burnPctPerHour = 0;
    let etaMinutes = null;
    let willExhaustBeforeReset = false;

    if (points.length >= 2 && typeof currentFrac === 'number') {
      const endPoint = points[points.length - 1];
      const staleGapMs = Math.max(0, nowMs - endPoint.t);
      let segmentStart = endPoint;
      for (let i = points.length - 1; i >= 1; i--) {
        if (points[i].v - points[i - 1].v > 0.05) break;
        segmentStart = points[i - 1];
      }

      const elapsedMs = endPoint.t - segmentStart.t;
      const drop = segmentStart.v - endPoint.v;

      if (staleGapMs <= 2 * config.pollIntervalMs && elapsedMs >= 5 * 60_000 && drop >= 0.005) {
        const rawRate = (drop * 100) / (elapsedMs / 3_600_000);
        if (rawRate > 0) {
          burnPctPerHour = Math.round(rawRate * 100) / 100;
          etaMinutes =
            currentFrac <= 0.001
              ? 0
              : Math.max(0, Math.round(((currentFrac * 100) / rawRate) * 60 - staleGapMs / 60_000));

          const resetMs = resetTime ? new Date(resetTime).getTime() : NaN;
          const validResetMs =
            Number.isFinite(resetMs) && new Date(resetMs).getUTCFullYear() > 1971 ? resetMs : null;
          willExhaustBeforeReset = Boolean(
            validResetMs && validResetMs > nowMs && nowMs + etaMinutes * 60_000 < validResetMs
          );
        }
      }
    }

    buckets[spec.bucketId] = {
      burnPctPerHour,
      etaMinutes,
      willExhaustBeforeReset,
      resetTime: resetTime || null,
      remainingFraction: currentFrac,
    };

    if (etaMinutes !== null) {
      candidates.push({
        bucketId: spec.bucketId,
        pool: spec.pool,
        window: spec.window,
        burnPctPerHour,
        etaMinutes,
        willExhaustBeforeReset,
      });
    }
  }

  let mostUrgentEta = null;
  if (candidates.length > 0) {
    const urgent = candidates.filter((c) => c.willExhaustBeforeReset);
    const pool = urgent.length > 0 ? urgent : candidates;
    pool.sort((a, b) => a.etaMinutes - b.etaMinutes);
    mostUrgentEta = pool[0];
  }

  return {
    accountEmail: normEmail,
    sampleCount24h,
    sampleCount7d,
    series24h,
    series7d,
    buckets,
    mostUrgentEta,
  };
}

export function createHistoryStore(historyFile = config.historyFile) {
  const jsonl = createJsonlRetentionStore({
    file: historyFile,
    retentionMs: config.historyRetentionMs,
    logTag: 'AGY history',
  });

  let samples = jsonl.loadAll({ compactThreshold: config.historyPruneThreshold });
  let version = 1;
  const analyticsCache = new Map();

  function record(groups, accountEmail, now = Date.now()) {
    const bucketMap = extractBucketsMap(groups);
    const g5h = bucketMap.get('gemini-5h');
    const gw = bucketMap.get('gemini-weekly');
    const t5h = bucketMap.get('3p-5h');
    const tw = bucketMap.get('3p-weekly');

    const email = normalizeEmail(accountEmail) || null;
    const sample = {
      t: now,
      email,
      g5h: g5h ? g5h.fraction : null,
      gw: gw ? gw.fraction : null,
      t5h: t5h ? t5h.fraction : null,
      tw: tw ? tw.fraction : null,
      g5hReset: g5h ? g5h.resetTime : null,
      gwReset: gw ? gw.resetTime : null,
      t5hReset: t5h ? t5h.resetTime : null,
      twReset: tw ? tw.resetTime : null,
    };

    let prev = null;
    for (let i = samples.length - 1; i >= 0; i--) {
      if ((normalizeEmail(samples[i].email) || null) === email) {
        prev = samples[i];
        break;
      }
    }

    // Reject backward clock jumps for the same account; preserve sorted order across accounts.
    if (prev && now <= prev.t) return;

    let shouldAppend = !prev || now - prev.t >= 60_000;
    if (!shouldAppend && prev) {
      for (const key of ['g5h', 'gw', 't5h', 'tw']) {
        const a = prev[key];
        const b = sample[key];
        if (
          (a === null) !== (b === null) ||
          (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) >= 0.005)
        ) {
          shouldAppend = true;
          break;
        }
      }
    }

    if (!shouldAppend) return;

    if (samples.length === 0 || now >= samples[samples.length - 1].t) {
      samples.push(sample);
    } else {
      let idx = samples.length;
      while (idx > 0 && samples[idx - 1].t > now) idx--;
      samples.splice(idx, 0, sample);
    }
    jsonl.appendRow(sample);

    const cutoff = now - config.historyRetentionMs;
    const kept = samples.filter((s) => s.t >= cutoff);
    if (samples.length - kept.length > config.historyPruneThreshold) {
      samples = kept;
      jsonl.compact(samples);
    }

    version++;
    analyticsCache.clear();
  }

  function getWindowSamples(accountEmail, bucketId, maxAgeMs, nowMs = Date.now()) {
    const spec = SPEC_BY_ID.get(bucketId);
    if (!spec) return [];
    const normEmail = normalizeEmail(accountEmail) || null;
    const cutoff = nowMs - maxAgeMs;
    const out = [];
    for (let i = samples.length - 1; i >= 0; i--) {
      const s = samples[i];
      if (!s || typeof s.t !== 'number' || s.t < cutoff || s.t > nowMs + 60_000) continue;
      const sEmail = normalizeEmail(s.email) || null;
      if ((normEmail ? sEmail === normEmail : sEmail === null) && typeof s[spec.field] === 'number') {
        out.push({
          t: s.t,
          remainingFraction: s[spec.field],
          resetAt: s[spec.resetField] || null,
        });
      }
      if (out.length >= 24) break;
    }
    return out.reverse();
  }

  function getAnalytics(groups, accountEmail, nowMs = Date.now()) {
    const liveMap = extractBucketsMap(groups);
    const sig = BUCKET_SPECS.map(({ bucketId }) => {
      const b = liveMap.get(bucketId);
      return b ? `${b.fraction}:${b.resetTime || ''}` : '';
    }).join(',');
    const emailKey = normalizeEmail(accountEmail);
    const timeBucket = Math.floor(nowMs / 15_000);
    const cacheKey = `${version}|${emailKey}|${timeBucket}|${sig}`;

    const cached = analyticsCache.get(emailKey);
    if (cached && cached.cacheKey === cacheKey) return cached.value;

    const computed = computeQuotaAnalytics(samples, groups, accountEmail, nowMs);
    analyticsCache.set(emailKey, { cacheKey, value: computed });
    return computed;
  }

  return {
    record,
    getWindowSamples,
    getAnalytics,
    count: () => samples.length,
  };
}
