import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { HttpError, UUID_RE, agySpawnEnv, config } from '../config.mjs';
import {
  assertWakeupJsonOk,
  extractEmailFromLog,
  parseAgyJsonCommand,
  parseAgyModelsOutput,
} from './parsers.mjs';
import {
  createPrivateLogFile,
  ensureProfileHomeDir,
  getPrivateRuntimeDir,
  resolveProfilePaths,
} from './profiles.mjs';
import { WARMUP_PROMPT, selectLightestPoolModel } from './wakeup-helpers.mjs';

const highPriorityQueue = [];
const normalPriorityQueue = [];
const activeExecutions = new Map(); // child -> { profileId, allowDuringShutdown, isDone }
const blockedProfiles = new Set();
let cliActive = false;
let shuttingDown = false;

export function isProfileBlocked(profileId) {
  return Boolean(profileId && blockedProfiles.has(profileId));
}

export function killProcessGroup(child, graceMs = 1_200, { isDone } = {}) {
  if (!child) return;
  const checkDone =
    typeof isDone === 'function'
      ? isDone
      : () => child.exitCode !== null || child.signalCode !== null;
  if (checkDone()) return;
  const signalGroup = (sig) => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill(sig);
      } catch {
        // Ignore exit race / ESRCH.
      }
    }
  };
  signalGroup('SIGTERM');
  setTimeout(() => {
    if (!checkDone()) signalGroup('SIGKILL');
  }, graceMs).unref?.();
}

function pickNextQueuedTask() {
  for (const queue of [highPriorityQueue, normalPriorityQueue]) {
    if (!shuttingDown) {
      if (queue.length > 0) return queue.shift();
    } else {
      const idx = queue.findIndex((item) => item.allowDuringShutdown);
      if (idx !== -1) return queue.splice(idx, 1)[0];
    }
  }
  return null;
}

function drainCliQueue() {
  if (cliActive) return;
  const next = pickNextQueuedTask();
  if (!next) return;
  cliActive = true;
  Promise.resolve()
    .then(next.fn)
    .then(next.resolve, next.reject)
    .finally(() => {
      cliActive = false;
      drainCliQueue();
    });
}

function enqueueCliTask(fn, { priority = 'normal', profileId = 'primary', allowDuringShutdown = false } = {}) {
  if (shuttingDown && !allowDuringShutdown) {
    return Promise.reject(new HttpError(503, '服务正在关闭'));
  }
  if (blockedProfiles.has(profileId)) {
    return Promise.reject(new HttpError(409, '该 Profile 正在删除'));
  }
  return new Promise((resolve, reject) => {
    const queue = priority === 'high' ? highPriorityQueue : normalPriorityQueue;
    queue.push({ fn, resolve, reject, profileId, allowDuringShutdown });
    drainCliQueue();
  });
}

const MAX_CLI_BUFFER_BYTES = 4 * 1024 * 1024;

/**
 * Executes a detached child process (`spawn` with `detached: true` so PGID === child.pid)
 * and enforces timeout and maxBuffer via process-group signaling (`killProcessGroup`)
 * so grandchildren are never orphaned on timeout, cancellation, or shutdown.
 */
function spawnTrackedExecFile(
  cmd,
  args,
  { timeoutMs = 25_000, profileId = 'primary', allowDuringShutdown = false, env, cwd }
) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let maxBufferExceeded = false;
    let settled = false;
    let closed = false;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const child = spawn(cmd, args, {
      env,
      ...(cwd ? { cwd } : {}),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const isDone = () => closed;
    activeExecutions.set(child, { profileId, allowDuringShutdown, isDone });

    const finish = (err, stdout, stderr) => {
      closed = true;
      clearTimeout(timer);
      activeExecutions.delete(child);
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    const collect = (chunks, getBytes, setBytes, chunk) => {
      const next = getBytes() + chunk.length;
      if (next > MAX_CLI_BUFFER_BYTES) {
        if (!maxBufferExceeded) {
          maxBufferExceeded = true;
          killProcessGroup(child, 1_000, { isDone });
        }
        return;
      }
      setBytes(next);
      chunks.push(chunk);
    };

    child.stdout.on('data', (chunk) =>
      collect(stdoutChunks, () => stdoutBytes, (n) => { stdoutBytes = n; }, chunk)
    );
    child.stderr.on('data', (chunk) =>
      collect(stderrChunks, () => stderrBytes, (n) => { stderrBytes = n; }, chunk)
    );

    child.on('error', (err) => {
      err.stdout = Buffer.concat(stdoutChunks).toString('utf8');
      err.stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish(err);
    });

    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (timedOut) {
        finish(
          Object.assign(new Error('agy 请求超时'), {
            timedOut: true,
            killed: true,
            code: 'ETIMEDOUT',
            signal: signal || 'SIGTERM',
            stdout,
            stderr,
          })
        );
        return;
      }
      if (maxBufferExceeded) {
        finish(
          Object.assign(new Error('agy 输出超出最大缓冲限制'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            killed: true,
            stdout,
            stderr,
          })
        );
        return;
      }
      if (code !== 0 || signal) {
        finish(
          Object.assign(new Error(`Command failed: ${cmd} ${args.join(' ')}`), {
            code: code ?? null,
            signal: signal || null,
            killed: Boolean(signal),
            stdout,
            stderr,
          })
        );
        return;
      }
      finish(null, stdout, stderr);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child, 1_200, { isDone });
    }, timeoutMs);
    timer.unref?.();
  });
}

export function cancelProfileCliTasks(profileId) {
  if (!profileId) return;
  const err = new HttpError(409, '该 Profile 已被删除');
  for (const queue of [highPriorityQueue, normalPriorityQueue]) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].profileId === profileId) {
        const [item] = queue.splice(i, 1);
        item.reject(err);
      }
    }
  }
  for (const [child, meta] of activeExecutions.entries()) {
    if (meta.profileId === profileId) {
      killProcessGroup(child, 1_000, { isDone: meta.isDone });
    }
  }
}

export function beginProfileDelete(profileId) {
  if (!profileId) return;
  blockedProfiles.add(profileId);
  cancelProfileCliTasks(profileId);
}

export function endProfileDelete(profileId) {
  if (profileId) blockedProfiles.delete(profileId);
}

export function killActiveAgyProcesses() {
  shuttingDown = true;
  const err = new HttpError(503, '服务正在关闭');
  for (const queue of [highPriorityQueue, normalPriorityQueue]) {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (!queue[i].allowDuringShutdown) {
        const [item] = queue.splice(i, 1);
        item.reject(err);
      }
    }
  }
  for (const [child, meta] of activeExecutions.entries()) {
    if (!meta.allowDuringShutdown) {
      killProcessGroup(child, 1_200, { isDone: meta.isDone });
      activeExecutions.delete(child);
    }
  }
}

export async function runAgyCli(
  args,
  {
    profile = null,
    logFile,
    timeoutMs = 25_000,
    keepLog = false,
    cwd,
    priority = 'normal',
    allowDuringShutdown = false,
  } = {}
) {
  const profileId = resolveProfilePaths(profile).id;
  return enqueueCliTask(
    async () => {
      if (blockedProfiles.has(profileId)) {
        throw new HttpError(409, '该 Profile 正在删除');
      }
      if (profile && !profile.isPrimary) ensureProfileHomeDir(profile);
      const fullArgs = logFile ? ['--log-file', logFile, ...args] : [...args];
      try {
        return await spawnTrackedExecFile(config.agyBin, fullArgs, {
          env: agySpawnEnv(profile),
          timeoutMs,
          profileId,
          allowDuringShutdown,
          ...(cwd ? { cwd } : {}),
        });
      } finally {
        if (logFile && !keepLog) {
          await rm(logFile, { force: true }).catch(() => {});
        }
      }
    },
    { priority, profileId, allowDuringShutdown }
  );
}

export function cleanupProfileTempLogs(profileId) {
  const runtimeDir = path.join(path.dirname(config.cacheFile), '.runtime');
  try {
    if (!existsSync(runtimeDir)) return;
    const token = `-${profileId}-`;
    for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.log') && entry.name.includes(token)) {
        rmSync(path.join(runtimeDir, entry.name), { force: true });
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

export function cleanupAllTempLogs() {
  const runtimeDir = path.join(path.dirname(config.cacheFile), '.runtime');
  try {
    if (!existsSync(runtimeDir)) return;
    for (const entry of readdirSync(runtimeDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.log')) {
        rmSync(path.join(runtimeDir, entry.name), { force: true });
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

async function runWithPrivateLog(prefix, profile, args, { timeoutMs, priority, keepLog = false }) {
  const paths = resolveProfilePaths(profile);
  const logFile = createPrivateLogFile(prefix, paths.id);
  const res = await runAgyCli(args, { profile, logFile, timeoutMs, priority, keepLog });
  return { ...res, logFile };
}

export async function fetchUsageRaw(profile = null, { priority = 'normal' } = {}) {
  const paths = resolveProfilePaths(profile);
  const logFile = createPrivateLogFile('usage', paths.id);
  try {
    const { stdout } = await runAgyCli(
      ['-p', '/usage', '--output-format', 'json', '--print-timeout', '25s'],
      { profile, logFile, timeoutMs: 30_000, keepLog: true, priority }
    );
    const data = parseAgyJsonCommand(stdout, 'usage');
    if (!Array.isArray(data.groups)) throw new Error('Unexpected agy /usage payload: missing groups');
    const accountEmail = await extractEmailFromLog(logFile);
    return { groups: data.groups, description: data.description || '', accountEmail };
  } catch (err) {
    if (err && typeof err === 'object' && !err.accountEmail) {
      const email = await extractEmailFromLog(logFile);
      if (email) err.accountEmail = email;
    }
    throw err;
  } finally {
    await rm(logFile, { force: true }).catch(() => {});
  }
}

export async function fetchAvailableModels(profile = null, { priority = 'normal' } = {}) {
  const { stdout } = await runWithPrivateLog('models', profile, ['models'], {
    timeoutMs: 25_000,
    priority,
  });
  return parseAgyModelsOutput(stdout);
}

export async function fetchAiCredits(profile = null, { priority = 'normal' } = {}) {
  const { stdout } = await runWithPrivateLog(
    'credits',
    profile,
    ['-p', '/credits', '--output-format', 'json', '--print-timeout', '15s'],
    { timeoutMs: 20_000, priority }
  );
  const data = parseAgyJsonCommand(stdout, 'credits');
  return {
    remainingCredits: Number.isFinite(Number(data.remaining_credits)) ? Number(data.remaining_credits) : 0,
    upgradeUri: typeof data.upgrade_uri === 'string' ? data.upgrade_uri : '',
    fetchedAt: new Date().toISOString(),
  };
}

const WAKEUP_CWD_NAME = 'beszel-agy-wakeup-cwd';

function ensureWakeupCwd() {
  const dir = path.join(getPrivateRuntimeDir(), WAKEUP_CWD_NAME);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function listConversationDbIds(agyDataDir) {
  const ids = new Set();
  const convDir = path.join(agyDataDir, 'conversations');
  try {
    if (!existsSync(convDir)) return ids;
    for (const entry of readdirSync(convDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const base = entry.name.slice(0, -3);
      if (UUID_RE.test(base)) ids.add(base.toLowerCase());
    }
  } catch {
    // Best-effort scan.
  }
  return ids;
}

function extractConversationIdsFromText(text) {
  const ids = new Set();
  const s = String(text || '');
  if (!s) return ids;
  const patterns = [
    /"(?:conversation_id|conversationId|session_id|sessionId|cascade_id|cascadeId)"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi,
    /(?:conversation[_-]?id|cascade[_-]?id|session[_-]?id)\s*[=:]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi,
    /conversations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db/gi,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(s)) !== null) {
      const id = m[1].toLowerCase();
      if (UUID_RE.test(id)) ids.add(id);
    }
  }
  return ids;
}

async function filterPrimaryWarmupConvIds(conversationsDb, candidateIds, wakeupCwd) {
  const matched = [];
  if (!existsSync(conversationsDb) || candidateIds.length === 0) return matched;
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(conversationsDb, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 1000;');
    } catch {
      // Ignore pragma restrictions.
    }
    const stmt = db.prepare(
      'SELECT conversation_id, title, preview, workspace_uris FROM conversation_summaries WHERE conversation_id = ?'
    );
    for (const id of candidateIds) {
      const row = stmt.get(id);
      if (!row) continue;
      const ws = String(row.workspace_uris || '');
      const title = String(row.title || '');
      const preview = String(row.preview || '');
      if (
        ws.includes(WAKEUP_CWD_NAME) ||
        ws.includes(wakeupCwd) ||
        title.includes(WARMUP_PROMPT) ||
        preview.includes(WARMUP_PROMPT)
      ) {
        matched.push(id);
      }
    }
  } catch {
    // Best-effort read-only inspection.
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
  return matched;
}

export async function sendWarmupPing(
  profile = null,
  { pool = 'gemini', availableModels = [], priority = 'normal' } = {}
) {
  const model = selectLightestPoolModel(pool, availableModels);
  const paths = resolveProfilePaths(profile);
  const wakeupCwd = ensureWakeupCwd();
  const wakeupLogFile = createPrivateLogFile('wakeup', paths.id);
  const beforeIds = listConversationDbIds(paths.agyDataDir);

  let rawStdout = '';
  let rawStderr = '';

  try {
    const res = await runAgyCli(
      [
        '-p',
        WARMUP_PROMPT,
        '--model',
        model.id,
        '--effort',
        'low',
        '--mode',
        'plan',
        '--disable-slash-commands',
        '--output-format',
        'json',
        '--print-timeout',
        '30s',
      ],
      {
        profile,
        logFile: wakeupLogFile,
        timeoutMs: 35_000,
        keepLog: true,
        cwd: wakeupCwd,
        priority,
      }
    );
    rawStdout = String(res?.stdout || '');
    rawStderr = String(res?.stderr || '');
    assertWakeupJsonOk(rawStdout);
    return { ok: true, pool, modelId: model.id, modelLabel: model.label };
  } catch (err) {
    rawStdout = rawStdout || String(err?.stdout || '');
    rawStderr = rawStderr || String(err?.stderr || '');
    throw err;
  } finally {
    const cleanupIds = new Set();
    for (const id of extractConversationIdsFromText(rawStdout)) cleanupIds.add(id);
    for (const id of extractConversationIdsFromText(rawStderr)) cleanupIds.add(id);

    try {
      if (existsSync(wakeupLogFile)) {
        const logText = await readFile(wakeupLogFile, 'utf8');
        for (const id of extractConversationIdsFromText(logText)) cleanupIds.add(id);
      }
    } catch {
      // Ignore temporary log read errors.
    }

    const afterIds = listConversationDbIds(paths.agyDataDir);
    const newIds = [...afterIds].filter((id) => !beforeIds.has(id));
    if (!profile?.isPrimary) {
      for (const id of newIds) cleanupIds.add(id);
    } else if (newIds.length > 0) {
      const matched = await filterPrimaryWarmupConvIds(paths.conversationsDb, newIds, wakeupCwd);
      for (const id of matched) cleanupIds.add(id);
    }

    await rm(wakeupLogFile, { force: true }).catch(() => {});

    const cleanList = [...cleanupIds].filter((id) => UUID_RE.test(id));
    if (
      cleanList.length > 0 &&
      !blockedProfiles.has(paths.id) &&
      (paths.isPrimary || existsSync(paths.homeDir))
    ) {
      const cleanLogFile = createPrivateLogFile('compact', paths.id);
      await runAgyCli(['conversations', 'clean', '--yes', ...cleanList], {
        profile,
        logFile: cleanLogFile,
        timeoutMs: 15_000,
        priority,
        allowDuringShutdown: true,
      }).catch((err) => {
        console.warn('[AGY wakeup] Failed to clean ephemeral conversation(s):', err?.message || err);
      });
    }
  }
}
