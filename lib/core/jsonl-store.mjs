import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeFileAtomically } from '../config.mjs';

/**
 * Shared 0600-hardened JSONL retention store for time-series quota histories.
 * Handles tolerant line-by-line load, append, retention pruning, and atomic compaction.
 */
export function createJsonlRetentionStore({
  file,
  retentionMs,
  logTag = 'jsonl-store',
  now = () => Date.now(),
  validateRow = (row) => Boolean(row && typeof row.t === 'number' && Number.isFinite(row.t)),
}) {
  function writeAll(rows) {
    const body = rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    writeFileAtomically(file, body, { mode: 0o600 });
  }

  function loadAll({ compactThreshold = 50 } = {}) {
    const currentNow = now();
    const cutoff = currentNow - retentionMs;
    const loaded = [];
    let droppedOld = 0;
    let corruptLines = 0;

    if (!existsSync(file)) return loaded;
    try {
      chmodSync(file, 0o600);
    } catch {
      // Ignore chmod error if not file owner.
    }

    try {
      const raw = readFileSync(file, 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const row = JSON.parse(trimmed);
          if (!validateRow(row, currentNow)) {
            corruptLines++;
            continue;
          }
          if (row.t < cutoff) {
            droppedOld++;
            continue;
          }
          loaded.push(row);
        } catch {
          corruptLines++;
        }
      }
      loaded.sort((a, b) => a.t - b.t);
      if (droppedOld + corruptLines > compactThreshold) {
        try {
          writeAll(loaded);
        } catch (err) {
          console.warn(`[${logTag}] Could not compact history on startup:`, err?.code || err?.message);
        }
      }
    } catch (err) {
      console.warn(`[${logTag}] Could not read history file:`, err?.code || err?.message);
    }
    return loaded;
  }

  function appendRow(row) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (err) {
      console.warn(`[${logTag}] Could not persist sample:`, err?.code || err?.message);
      return false;
    }
  }

  function compact(rows) {
    try {
      writeAll(rows);
      return true;
    } catch (err) {
      console.warn(`[${logTag}] Could not compact history:`, err?.code || err?.message);
      return false;
    }
  }

  return { loadAll, appendRow, compact };
}
