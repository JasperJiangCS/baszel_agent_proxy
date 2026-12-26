import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError, UUID_RE, config, stripAnsi } from '../config.mjs';
import { runAgyCli } from './agy-cli.mjs';
import { extractAgyErrorMessage, parseConversationsListOutput } from './parsers.mjs';
import { createPrivateLogFile, resolveProfilePaths } from './profiles.mjs';

const execFileAsync = promisify(execFile);
const profileAgentState = new Map();

function getProfileAgentState(profileId) {
  let st = profileAgentState.get(profileId);
  if (!st) {
    st = {
      inFlightPromise: null,
      lastFetchedAt: 0,
      lastDetail: null,
      lastSummary: null,
      compactInFlight: false,
    };
    profileAgentState.set(profileId, st);
  }
  return st;
}

export function clearAgentCache(profileId) {
  if (profileId) profileAgentState.delete(profileId);
}

function formatWorkspaceName(workspaceUrisRaw) {
  if (!workspaceUrisRaw) return '';
  try {
    const arr = JSON.parse(workspaceUrisRaw);
    if (!Array.isArray(arr) || !arr.length) return '';
    return arr.map((u) => String(u || '').replace(/^file:\/\//i, '')).filter(Boolean).join(', ');
  } catch {
    return String(workspaceUrisRaw || '');
  }
}

function isDbRowRunning(row) {
  return Boolean(
    row &&
      !Number(row.killed) &&
      (row.status === 'CASCADE_RUN_STATUS_RUNNING' || Number(row.not_fully_idle) !== 0)
  );
}

async function readConversationDbSummaries(conversationsDb) {
  if (!existsSync(conversationsDb)) return { rows: [], error: null };
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(conversationsDb, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000;');
    } catch {
      // Ignore pragma restriction on read-only handles if any.
    }
    const rows = db
      .prepare(
        `SELECT conversation_id, title, step_count, last_modified_time, status,
                agent_name, parent_conversation_id, nesting_depth,
                not_fully_idle, killed, last_user_input_time, workspace_uris
         FROM conversation_summaries
         ORDER BY last_modified_time DESC
         LIMIT 40`
      )
      .all();
    return { rows: Array.isArray(rows) ? rows : [], error: null };
  } catch (err) {
    return { rows: [], error: `读取会话摘要库失败：${err?.message || err}` };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}

async function readLiveAgyProcesses() {
  try {
    const { stdout } = await execFileAsync(
      'ps',
      ['-eo', 'pid=,ppid=,etime=,pcpu=,pmem=,args='],
      { timeout: 5_000, maxBuffer: 512 * 1024 }
    );
    const procs = [];
    for (const rawLine of String(stdout || '').split('\n')) {
      const line = rawLine.trim();
      if (!line || /beszel-agy-proxy|orca-provider-exec|beszel-agy-|grep\s/i.test(line)) continue;
      const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/);
      if (!match) continue;
      const args = match[6].trim();
      if (!/^(?:\S*\/)?agy(?:\s|$)/.test(args)) continue;
      if (
        /conversations\s+(list|compact|clean)|-p\s+\/(usage|credits)|--log-file\s+\S*\/(?:\.runtime|beszel-agy)|(?:^|\s)(?:models|acp\s+--login)(?:\s|$)/i.test(
          args
        )
      ) {
        continue;
      }
      let mode = 'cli';
      if (/(?:^|\s)acp(?:\s|$)/.test(args)) mode = 'acp';
      else if (/remote-control/.test(args)) mode = 'remote';
      procs.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        elapsed: match[3],
        cpuPct: Number(match[4]) || 0,
        memPct: Number(match[5]) || 0,
        mode,
      });
    }
    return procs;
  } catch {
    return [];
  }
}

async function readStorageBreakdown(paths) {
  const dirs = [
    { key: 'conversationsBytes', path: path.join(paths.agyDataDir, 'conversations') },
    { key: 'brainBytes', path: path.join(paths.agyDataDir, 'brain') },
    { key: 'logBytes', path: path.join(paths.agyDataDir, 'log') },
  ];
  const existing = dirs.filter((d) => existsSync(d.path));
  const result = { conversationsBytes: 0, brainBytes: 0, logBytes: 0, dbBytes: 0, totalBytes: 0 };

  if (existing.length > 0) {
    try {
      const { stdout } = await execFileAsync('du', ['-sb', ...existing.map((d) => d.path)], {
        timeout: 5_000,
        maxBuffer: 64 * 1024,
      });
      for (const line of String(stdout || '').split('\n')) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const found = existing.find((d) => d.path === m[2].trim());
        if (found) result[found.key] = Number(m[1]) || 0;
      }
    } catch {
      // Ignore du errors.
    }
  }

  for (const suffix of ['', '-wal', '-shm']) {
    try {
      const p = `${paths.conversationsDb}${suffix}`;
      if (existsSync(p)) result.dbBytes += statSync(p).size;
    } catch {
      // Ignore stat error.
    }
  }

  result.totalBytes =
    result.conversationsBytes + result.brainBytes + result.logBytes + result.dbBytes;
  return result;
}

export async function collectAgentsAndConversations(
  profile = null,
  { fresh = false, priority } = {}
) {
  const paths = resolveProfilePaths(profile);
  const st = getProfileAgentState(paths.id);
  const cliPriority = priority || (fresh ? 'high' : 'normal');

  if (!fresh && st.lastDetail && Date.now() - st.lastFetchedAt < config.agentsCacheTtlMs) {
    return st.lastDetail;
  }
  if (st.inFlightPromise) return st.inFlightPromise;

  const convDir = path.join(paths.agyDataDir, 'conversations');

  st.inFlightPromise = (async () => {
    try {
      const [convListRes, dbRes, processes, storage] = await Promise.all([
        (async () => {
          if (!existsSync(convDir)) {
            return { totalCount: 0, totalSizeText: '0 B', totalSizeBytes: 0, conversations: [], error: null };
          }
          try {
            const { stdout } = await runAgyCli(
              ['conversations', 'list', '--limit', '0', '--sort', 'size'],
              { profile, logFile: createPrivateLogFile('conv', paths.id), timeoutMs: 15_000, priority: cliPriority }
            );
            return { ...parseConversationsListOutput(stdout), error: null };
          } catch (err) {
            return {
              totalCount: 0,
              totalSizeText: '0 B',
              totalSizeBytes: 0,
              conversations: [],
              error: `读取会话列表失败：${extractAgyErrorMessage(err)}`,
            };
          }
        })(),
        readConversationDbSummaries(paths.conversationsDb),
        paths.isPrimary ? readLiveAgyProcesses() : Promise.resolve([]),
        readStorageBreakdown(paths),
      ]);

      const dbRows = dbRes.rows;
      const errors = [convListRes.error, dbRes.error].filter(Boolean);
      const detailError = errors.length > 0 ? errors.join('；') : null;

      const dbById = new Map();
      for (const row of dbRows) {
        if (row?.conversation_id) dbById.set(row.conversation_id, row);
      }

      const merged = [];
      const seenIds = new Set();

      const pushMerged = (item, dbRow, fallbackTitle) => {
        const running = isDbRowRunning(dbRow);
        merged.push({
          id: item.id,
          title: item.title || dbRow?.title || fallbackTitle,
          sizeText: item.sizeText,
          sizeBytes: item.sizeBytes,
          modified: item.modified,
          listStatus: item.listStatus,
          runStatus: running ? 'running' : 'idle',
          stepCount: Number(dbRow?.step_count) || 0,
          agentName: dbRow?.agent_name || '',
          parentConversationId: dbRow?.parent_conversation_id || '',
          nestingDepth: Number(dbRow?.nesting_depth) || 0,
          workspace: formatWorkspaceName(dbRow?.workspace_uris),
          lastUserInputTime: dbRow?.last_user_input_time || '',
        });
      };

      for (const item of convListRes.conversations) {
        seenIds.add(item.id);
        pushMerged(item, dbById.get(item.id), '(未命名会话)');
      }

      for (const dbRow of dbRows) {
        if (!dbRow?.conversation_id || seenIds.has(dbRow.conversation_id) || !isDbRowRunning(dbRow)) {
          continue;
        }
        pushMerged(
          {
            id: dbRow.conversation_id,
            title: '',
            sizeText: '-',
            sizeBytes: 0,
            modified: String(dbRow.last_modified_time || '').slice(0, 16),
            listStatus: 'running',
          },
          dbRow,
          '(运行中会话)'
        );
      }

      merged.sort((a, b) => {
        if (a.runStatus !== b.runStatus) return a.runStatus === 'running' ? -1 : 1;
        return (b.sizeBytes || 0) - (a.sizeBytes || 0);
      });

      const runningCount = merged.filter((c) => c.runStatus === 'running').length;
      const state =
        runningCount > 0 ? 'running' : paths.isPrimary && processes.length > 0 ? 'standby' : 'idle';

      const summary = {
        state,
        runningCount,
        processCount: processes.length,
        conversationCount: convListRes.totalCount || merged.length,
        totalSizeText: convListRes.totalSizeText,
        totalSizeBytes: convListRes.totalSizeBytes || storage.conversationsBytes,
        brainBytes: storage.brainBytes,
        logBytes: storage.logBytes,
        dbBytes: storage.dbBytes,
        fetchedAt: new Date().toISOString(),
      };

      st.lastFetchedAt = Date.now();
      st.lastSummary = summary;
      st.lastDetail = { summary, processes, storage, conversations: merged, error: detailError };
      return st.lastDetail;
    } finally {
      st.inFlightPromise = null;
    }
  })();

  return st.inFlightPromise;
}

export function getCachedAgentSummary(profileId = 'primary') {
  return profileAgentState.get(profileId)?.lastSummary || null;
}

export function ensureAgentSummaryFresh(profile = null) {
  const paths = resolveProfilePaths(profile);
  const st = getProfileAgentState(paths.id);
  if (!st.inFlightPromise && (!st.lastSummary || Date.now() - st.lastFetchedAt > 60_000)) {
    collectAgentsAndConversations(profile, { priority: 'normal' }).catch(() => {});
  }
}

export async function runConversationsCompact(profile = null, { dryRun = false, ids = [] } = {}) {
  const paths = resolveProfilePaths(profile);
  const st = getProfileAgentState(paths.id);
  if (st.compactInFlight) throw new HttpError(409, '会话压缩正在执行中，请稍候');

  const validIds = [];
  if (ids !== undefined && ids !== null) {
    if (!Array.isArray(ids)) throw new HttpError(400, 'ids 参数必须为数组');
    if (ids.length > 50) throw new HttpError(400, '单次最多指定 50 个会话 ID');
    for (const rawId of ids) {
      const trimmed = String(rawId || '').trim();
      if (!UUID_RE.test(trimmed)) throw new HttpError(400, `无效的会话 ID：${trimmed}`);
      validIds.push(trimmed);
    }
  }

  st.compactInFlight = true;
  try {
    const before = await collectAgentsAndConversations(profile, { fresh: true, priority: 'high' });
    const beforeBytes = before.summary.totalSizeBytes || before.storage.conversationsBytes || 0;

    if (!existsSync(path.join(paths.agyDataDir, 'conversations'))) {
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        output: '当前 Profile 暂无可压缩会话',
        beforeBytes,
        afterBytes: beforeBytes,
        savedBytes: 0,
        agents: before,
      };
    }

    const { stdout, stderr } = await runAgyCli(
      ['conversations', 'compact', dryRun ? '--dry-run' : '--yes', ...validIds],
      { profile, logFile: createPrivateLogFile('compact', paths.id), timeoutMs: 60_000, priority: 'high' }
    );
    const output = stripAnsi(`${stdout || ''}\n${stderr || ''}`).trim();

    const after = dryRun
      ? before
      : await collectAgentsAndConversations(profile, { fresh: true, priority: 'high' });
    const afterBytes = after.summary.totalSizeBytes || after.storage.conversationsBytes || 0;

    return {
      ok: true,
      dryRun: Boolean(dryRun),
      output: output || (dryRun ? '预检完成' : '压缩执行完成'),
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      agents: after,
    };
  } finally {
    st.compactInFlight = false;
  }
}
