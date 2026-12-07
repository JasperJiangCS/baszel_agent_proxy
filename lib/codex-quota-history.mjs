import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config, writeFileAtomically } from './config.mjs';

export const CODEX_SAMPLE_INTERVAL_MS = 5 * 60_000;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const RESET_AT_JITTER_MS = 5_000;
const WINDOWS = [
  { id: '5h', rangeMs: DAY_MS, trendMs: 2 * HOUR_MS, groupMs: 20 * 60_000 },
  { id: '7d', rangeMs: 7 * DAY_MS, trendMs: DAY_MS, groupMs: 2 * HOUR_MS },
];

function quotaPoints(samples, id, cutoff) {
  return samples.flatMap(({ t, windows }) => {
    const window = windows.find((entry) => entry.id === id);
    if (t < cutoff || !Number.isFinite(window?.usedPercent)) return [];
    return [{ t, remainingPercent: 100 - window.usedPercent, resetAt: window.resetAt }];
  });
}

function groupQuotaPeriods(points) {
  let periodId = 0;
  let periodResetMs = NaN;
  return points.map((point, index) => {
    const prev = points[index - 1];
    const resetMs = Date.parse(point.resetAt);
    const isIdleContinuation = index > 0 && prev.remainingPercent === 100 && point.remainingPercent === 100;
    const resetChanged = Number.isFinite(resetMs) !== Number.isFinite(periodResetMs) ||
      Math.abs(resetMs - periodResetMs) > RESET_AT_JITTER_MS;
    // Keep the first timestamp as the reference so small changes cannot accumulate across an active period,
    // while allowing sliding resetAt timestamps during continuous 100% idle stretches.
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
  if (!last || !(resetMs > now) || now - last.t > 2 * CODEX_SAMPLE_INTERVAL_MS) return unavailable;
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
  if (elapsed < CODEX_SAMPLE_INTERVAL_MS || drop < 0.5) return unavailable;

  const rate = drop * HOUR_MS / elapsed;
  const estimatedAt = last.t + last.remainingPercent * HOUR_MS / rate;
  return {
    burnPctPerHour: Math.round(rate * 100) / 100,
    etaMinutes: Math.max(0, Math.ceil((estimatedAt - now) / 60_000)),
    willExhaustBeforeReset: estimatedAt < resetMs,
    exhausted: false,
  };
}

export function createCodexQuotaHistory(file = process.env.CODEX_QUOTA_HISTORY_FILE || join(dirname(config.historyFile), 'codex-quota-history.jsonl')) {
  const byAccount = new Map();
  let pruneAt = Date.now() + HOUR_MS;

  function append(sample) {
    if (!byAccount.has(sample.accountId)) byAccount.set(sample.accountId, []);
    const list = byAccount.get(sample.accountId);
    if (sample.t > (list.at(-1)?.t ?? 0)) list.push(sample);
  }

  try {
    const now = Date.now();
    const cutoff = now - config.historyRetentionMs;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        const row = JSON.parse(line);
        if (typeof row?.accountId === 'string' && Number.isFinite(row.t) &&
            row.t >= cutoff && row.t <= now + 60_000 && Array.isArray(row.windows) &&
            row.windows.every((window) => window && typeof window.id === 'string' &&
              window.usedPercent >= 0 && window.usedPercent <= 100)) append(row);
      } catch {
        // A malformed or partial line does not invalidate other samples.
      }
    }
  } catch {
    // Start with an empty history when the file does not exist yet.
  }

  function record(accountId, quota, now = Date.now()) {
    const t = Date.parse(quota.fetchedAt);
    const windows = quota.windows.filter((window) => Number.isFinite(window.usedPercent));
    if (!Number.isFinite(t) || t > now + 60_000 || t < now - 2 * CODEX_SAMPLE_INTERVAL_MS || !windows.length) return;
    const previous = byAccount.get(accountId)?.at(-1);
    if (previous && Math.floor(t / CODEX_SAMPLE_INTERVAL_MS) <= Math.floor(previous.t / CODEX_SAMPLE_INTERVAL_MS)) return;

    const row = { accountId, t, windows };
    append(row);
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn('[Codex quota] Could not persist a quota sample:', error.code);
    }

    if (now < pruneAt) return;
    pruneAt = now + HOUR_MS;
    const cutoff = now - config.historyRetentionMs;
    for (const [id, samples] of byAccount) {
      const kept = samples.filter((sample) => sample.t >= cutoff);
      if (kept.length) byAccount.set(id, kept);
      else byAccount.delete(id);
    }
    try {
      const rows = [...byAccount.values()].flat().map((sample) => JSON.stringify(sample));
      writeFileAtomically(file, `${rows.join('\n')}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn('[Codex quota] Could not compact quota history:', error.code);
    }
  }

  function latest(accountId, id) {
    const samples = byAccount.get(accountId) || [];
    for (let i = samples.length - 1; i >= 0; i--) {
      const [point] = quotaPoints([samples[i]], id, 0);
      if (point) return point;
    }
    return null;
  }

  function details(accountId, quota, now = Date.now()) {
    const saved = byAccount.get(accountId) || [];
    const t = Date.parse(quota?.fetchedAt);
    const samples = quota && t > (saved.at(-1)?.t ?? 0) && t <= now + 60_000
      ? [...saved, { t, windows: quota.windows }]
      : saved;
    return {
      windows: WINDOWS.map(({ id, rangeMs, trendMs, groupMs }) => {
        const points = groupQuotaPeriods(quotaPoints(samples, id, now - rangeMs));
        const groups = new Map(points.map((point) => [`${point.periodId}:${Math.floor(point.t / groupMs)}`, point]));
        return { id, points: [...groups.values()], ...predict(points, trendMs, now) };
      }),
    };
  }

  return { record, latest, details };
}
