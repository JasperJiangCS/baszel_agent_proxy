import { dirname, join } from 'node:path';
import { config } from '../config.mjs';
import { createJsonlRetentionStore } from '../core/jsonl-store.mjs';
import { windowDurationMs } from '../core/quota-state.mjs';

export const SUB2API_SAMPLE_INTERVAL_MS = 5 * 60_000;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const RESET_AT_JITTER_MS = 5_000;

function isWeeklyWindowId(id) {
  return windowDurationMs(id) > DAY_MS;
}

function quotaPoints(samples, id, cutoff) {
  return samples.flatMap(({ t, windows }) => {
    const window = windows.find((entry) => entry.id === id);
    if (t < cutoff || !Number.isFinite(window?.usedPercent)) return [];
    return [{ t, usedPercent: window.usedPercent, remainingPercent: 100 - window.usedPercent, resetAt: window.resetAt }];
  });
}

function groupQuotaPeriods(points) {
  let periodId = 0;
  let periodResetMs = NaN;
  return points.map((point, index) => {
    const prev = points[index - 1];
    const resetMs = Date.parse(point.resetAt);
    const isIdleContinuation = index > 0 && prev.remainingPercent === 100 && point.remainingPercent === 100;
    const resetChanged =
      Number.isFinite(resetMs) !== Number.isFinite(periodResetMs) ||
      Math.abs(resetMs - periodResetMs) > RESET_AT_JITTER_MS;
    if (isIdleContinuation) {
      periodResetMs = resetMs;
    } else if (index === 0 || resetChanged || point.remainingPercent > prev.remainingPercent) {
      periodId++;
      periodResetMs = resetMs;
    }
    return { ...point, periodId };
  });
}

function predict(points, trendMs, now) {
  const last = points.at(-1);
  const resetMs = Date.parse(last?.resetAt);
  const unavailable = { burnPctPerHour: null, etaMinutes: null, willExhaustBeforeReset: null, exhausted: false };
  if (!last || !(resetMs > now) || now - last.t > 2 * SUB2API_SAMPLE_INTERVAL_MS) return unavailable;
  if (last.remainingPercent === 0) {
    return { ...unavailable, etaMinutes: 0, willExhaustBeforeReset: true, exhausted: true };
  }

  let start = last;
  for (let i = points.length - 2; i >= 0; i--) {
    const point = points[i];
    if (point.t < now - trendMs || point.periodId !== last.periodId) break;
    start = point;
  }
  const elapsed = last.t - start.t;
  const drop = start.remainingPercent - last.remainingPercent;
  if (elapsed < SUB2API_SAMPLE_INTERVAL_MS || drop < 0.5) return unavailable;

  const rate = (drop * HOUR_MS) / elapsed;
  const estimatedAt = last.t + (last.remainingPercent * HOUR_MS) / rate;
  return {
    burnPctPerHour: Math.round(rate * 100) / 100,
    etaMinutes: Math.max(0, Math.ceil((estimatedAt - now) / 60_000)),
    willExhaustBeforeReset: estimatedAt < resetMs,
    exhausted: false,
  };
}

/**
 * Multi-platform Sub2API quota history store.
 * Defaults to `codex-quota-history.jsonl` to preserve existing historical samples cleanly.
 */
export function createQuotaHistoryStore(
  file =
    process.env.SUB2API_QUOTA_HISTORY_FILE ||
    process.env.CODEX_QUOTA_HISTORY_FILE ||
    join(dirname(config.historyFile), 'codex-quota-history.jsonl'),
  { now = () => Date.now() } = {}
) {
  const byAccount = new Map();
  let pruneAt = now() + HOUR_MS;

  const jsonl = createJsonlRetentionStore({
    file,
    retentionMs: config.historyRetentionMs,
    logTag: 'Sub2API quota',
    now,
    validateRow: (row, currentNow) =>
      Boolean(
        typeof row?.accountId === 'string' &&
          Number.isFinite(row.t) &&
          row.t <= currentNow + 60_000 &&
          Array.isArray(row.windows) &&
          row.windows.every(
            (window) =>
              window &&
              typeof window.id === 'string' &&
              window.usedPercent >= 0 &&
              window.usedPercent <= 100
          )
      ),
  });

  function append(sample) {
    if (!byAccount.has(sample.accountId)) byAccount.set(sample.accountId, []);
    const list = byAccount.get(sample.accountId);
    if (sample.t > (list.at(-1)?.t ?? 0)) list.push(sample);
  }

  for (const row of jsonl.loadAll({ compactThreshold: config.historyPruneThreshold })) append(row);

  function record(accountId, quota, atMs = now()) {
    const t = Date.parse(quota?.fetchedAt);
    const windows = (Array.isArray(quota?.windows) ? quota.windows : [])
      .filter((w) => w && typeof w.id === 'string' && Number.isFinite(w.usedPercent))
      .map(({ id, usedPercent, resetAt }) => ({ id, usedPercent, resetAt }));
    if (
      !Number.isFinite(t) ||
      t > atMs + 60_000 ||
      t < atMs - 2 * SUB2API_SAMPLE_INTERVAL_MS ||
      !windows.length
    ) {
      return;
    }
    const previous = byAccount.get(accountId)?.at(-1);
    if (previous && Math.floor(t / SUB2API_SAMPLE_INTERVAL_MS) <= Math.floor(previous.t / SUB2API_SAMPLE_INTERVAL_MS)) {
      return;
    }

    const row = { accountId, t, windows };
    append(row);
    jsonl.appendRow(row);

    if (atMs < pruneAt) return;
    pruneAt = atMs + HOUR_MS;
    const cutoff = atMs - config.historyRetentionMs;
    for (const [id, samples] of byAccount) {
      const kept = samples.filter((sample) => sample.t >= cutoff);
      if (kept.length) byAccount.set(id, kept);
      else byAccount.delete(id);
    }
    jsonl.compact([...byAccount.values()].flat());
  }

  function latest(accountId, windowId) {
    const samples = byAccount.get(accountId) || [];
    for (let i = samples.length - 1; i >= 0; i--) {
      const [point] = quotaPoints([samples[i]], windowId, 0);
      if (point) return point;
    }
    return null;
  }

  function getWindowSamples(accountId, windowId, maxAgeMs, atMs = now()) {
    const saved = byAccount.get(accountId) || [];
    return quotaPoints(saved, windowId, atMs - maxAgeMs).slice(-24);
  }

  function details(accountId, quota, atMs = now()) {
    const saved = byAccount.get(accountId) || [];
    const t = Date.parse(quota?.fetchedAt);
    const samples =
      quota && t > (saved.at(-1)?.t ?? 0) && t <= atMs + 60_000
        ? [...saved, { t, windows: quota.windows }]
        : saved;

    const windowIds = [];
    const seen = new Set();
    for (const w of Array.isArray(quota?.windows) ? quota.windows : []) {
      if (w?.id && !seen.has(w.id)) {
        seen.add(w.id);
        windowIds.push(w.id);
      }
    }
    if (windowIds.length === 0) {
      for (const s of samples.slice(-10)) {
        for (const w of Array.isArray(s?.windows) ? s.windows : []) {
          if (w?.id && !seen.has(w.id)) {
            seen.add(w.id);
            windowIds.push(w.id);
          }
        }
      }
    }
    if (windowIds.length === 0) windowIds.push('5h', '7d');

    return {
      windows: windowIds.map((id) => {
        const weekly = isWeeklyWindowId(id);
        const rangeMs = weekly ? 7 * DAY_MS : DAY_MS;
        const trendMs = weekly ? DAY_MS : 2 * HOUR_MS;
        const groupMs = weekly ? 2 * HOUR_MS : 20 * 60_000;
        const points = groupQuotaPeriods(quotaPoints(samples, id, atMs - rangeMs));
        const groups = new Map(
          points.map((point) => [`${point.periodId}:${Math.floor(point.t / groupMs)}`, point])
        );
        return {
          id,
          label: quota?.windows?.find((w) => w.id === id)?.label || (weekly ? '7 天额度' : '5 小时额度'),
          isWeekly: weekly,
          points: [...groups.values()],
          ...predict(points, trendMs, atMs),
        };
      }),
    };
  }

  return { record, latest, getWindowSamples, details };
}
