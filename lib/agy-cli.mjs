import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  HttpError,
  UUID_RE,
  agySpawnEnv,
  config,
  parseSizeBytes,
  stripAnsi,
  writeFileAtomically,
} from './config.mjs';
import { ensureProfileHomeDir, resolveProfilePaths } from './profiles.mjs';
import { WARMUP_PROMPT, selectLightestPoolModel } from './wakeup.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_SETTINGS = Object.freeze({
  activeModel: 'Orchestrator (Neon)',
  useG1Credits: false,
});

const settingsCache = new Map();

const highPriorityQueue = [];
const normalPriorityQueue = [];
let cliActive = false;

function drainCliQueue() {
  if (cliActive) return;
  const next = highPriorityQueue.shift() || normalPriorityQueue.shift();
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

function enqueueCliTask(fn, priority = 'normal') {
  return new Promise((resolve, reject) => {
    const queue = priority === 'high' ? highPriorityQueue : normalPriorityQueue;
    queue.push({ fn, resolve, reject });
    drainCliQueue();
  });
}

/**
 * Run an `agy` CLI command with isolated profile env and temporary `--log-file`.
 */
export async function runAgyCli(
  args,
  { profile = null, logFile, timeoutMs = 25_000, keepLog = false, cwd, priority = 'normal' } = {}
) {
  return enqueueCliTask(async () => {
    if (profile && !profile.isPrimary) {
      ensureProfileHomeDir(profile);
    }
    const fullArgs = logFile ? ['--log-file', logFile, ...args] : [...args];
    try {
      return await execFileAsync(config.agyBin, fullArgs, {
        env: agySpawnEnv(profile),
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        ...(cwd ? { cwd } : {}),
      });
    } finally {
      if (logFile && !keepLog) {
        await rm(logFile, { force: true }).catch(() => {});
      }
    }
  }, priority);
}

export function cleanupAllTempLogs(profiles = []) {
  const list = Array.isArray(profiles) && profiles.length > 0 ? profiles : [null];
  const paths = [];
  for (const profile of list) {
    const resolved = resolveProfilePaths(profile);
    paths.push(...Object.values(resolved.logFiles));
  }
  for (const tmpLog of paths) {
    try {
      rmSync(tmpLog, { force: true });
    } catch {
      // Ignore.
    }
  }
}

export function hasProfileToken(profile = null) {
  try {
    return existsSync(resolveProfilePaths(profile).tokenFile);
  } catch {
    return false;
  }
}

export function getProfileTokenMtimeMs(profile = null) {
  try {
    return statSync(resolveProfilePaths(profile).tokenFile).mtimeMs;
  } catch {
    return null;
  }
}

const PROFILE_AUTH_CACHE_FILES = Object.freeze([
  { name: 'acp-auth-state.json', mode: 0o600 },
  { name: 'default_project_id.txt', mode: 0o600 },
]);

export function areProfileTokensIdentical(profileA, profileB) {
  try {
    const aPath = resolveProfilePaths(profileA).tokenFile;
    const bPath = resolveProfilePaths(profileB).tokenFile;
    if (!existsSync(aPath) || !existsSync(bPath)) return false;
    return readFileSync(aPath).equals(readFileSync(bPath));
  } catch {
    return false;
  }
}

/**
 * Copy a profile's OAuth token and auth-bound cache files to another profile atomically
 * without touching conversations, settings, or host runtime cache files.
 */
export function copyProfileAuthCredentials(sourceProfile, targetProfile) {
  const srcPaths = resolveProfilePaths(sourceProfile);
  const dstPaths = resolveProfilePaths(targetProfile);
  if (srcPaths.tokenFile === dstPaths.tokenFile) return;

  if (!existsSync(srcPaths.tokenFile)) {
    throw new HttpError(400, '源账号缺少登录凭证文件，无法切换');
  }

  const tokenBuf = readFileSync(srcPaths.tokenFile);
  if (!tokenBuf.length) {
    throw new HttpError(400, '源账号登录凭证文件为空，无法切换');
  }

  const srcCacheDir = path.join(srcPaths.agyDataDir, 'cache');
  const cachePayloads = PROFILE_AUTH_CACHE_FILES.map((spec) => {
    const srcPath = path.join(srcCacheDir, spec.name);
    return {
      ...spec,
      buf: existsSync(srcPath) ? readFileSync(srcPath) : null,
    };
  });

  if (targetProfile && !targetProfile.isPrimary) {
    ensureProfileHomeDir(targetProfile);
  }
  const dstCacheDir = path.join(dstPaths.agyDataDir, 'cache');
  mkdirSync(dstPaths.agyDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(dstCacheDir, { recursive: true, mode: 0o700 });

  writeFileAtomically(dstPaths.tokenFile, tokenBuf, { mode: 0o600 });
  for (const item of cachePayloads) {
    const dstPath = path.join(dstCacheDir, item.name);
    if (item.buf !== null) {
      writeFileAtomically(dstPath, item.buf, { mode: item.mode });
    } else {
      rmSync(dstPath, { force: true });
    }
  }
}

const ERROR_TEXT_URL_RE = /https?:\/\/[^\s"'<>]+/g;

/**
 * 截断错误文本，但绝不切断其中的 URL。
 * Google 的验证链接（v3/signin/continue?plt=...）约 320 字符，硬截断会直接废掉链接。
 */
export function truncatePreservingUrls(text, maxLen = 1200) {
  const value = String(text || '').trim();
  if (value.length <= maxLen) return value;

  const urls = value.match(ERROR_TEXT_URL_RE) || [];
  const longest = urls.reduce((a, b) => (b.length > a.length ? b : a), '');
  // 单个 URL 就超过上限时，优先保证链接完整可用。
  if (longest.length >= maxLen) return longest;

  const head = value
    .slice(0, Math.max(0, maxLen - longest.length - 2))
    .trimEnd();
  return `${head}\n${longest}`;
}

export function extractAgyErrorMessage(err) {
  const sources = [err?.stdout, err?.stderr, err?.message]
    .map((v) => stripAnsi(v || '').trim())
    .filter(Boolean);

  for (const s of sources) {
    const jsonStart = s.indexOf('{');
    const jsonEnd = s.lastIndexOf('}');
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        const parsed = JSON.parse(s.slice(jsonStart, jsonEnd + 1));
        if (typeof parsed?.error === 'string' && parsed.error.trim()) {
          return truncatePreservingUrls(parsed.error.trim());
        }
      } catch {
        // Ignore malformed JSON snippets and fall back to text extraction.
      }
    }
  }

  for (const s of sources) {
    const match = s.match(/^error:\s*(.+)$/im);
    if (match?.[1]?.trim()) {
      return truncatePreservingUrls(match[1].trim());
    }
  }

  if (err?.code === 'ENOENT') {
    return '未找到 agy CLI 可执行文件';
  }
  if (err?.code === 'EACCES') {
    return 'agy CLI 无执行权限';
  }
  if (
    err?.killed ||
    err?.code === 'ETIMEDOUT' ||
    err?.signal === 'SIGTERM' ||
    /timed out|timeout/i.test(sources.join('\n'))
  ) {
    return 'agy 请求超时（请检查网络或代理连接）';
  }

  const fallback = (err?.message ? stripAnsi(err.message) : sources[0] || 'Unknown error')
    .replace(/^Command failed:[^\n]*\n?/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return truncatePreservingUrls(fallback || 'Unknown error');
}

export function isEligibilityError(err) {
  const combined = [
    extractAgyErrorMessage(err),
    ...[err?.stdout, err?.stderr, err?.message].map((v) => stripAnsi(v || '')),
  ].join('\n');
  return /eligibility check failed|not eligible for antigravity|not currently available in your location/i.test(
    combined
  );
}

export function isUnauthenticatedError(err) {
  const msg = stripAnsi(
    [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n')
  );
  return /not logged into|not logged in|unauthenticated|no stored token|sign in|login required/i.test(
    msg
  );
}

export function classifyAgyError(err) {
  const message = extractAgyErrorMessage(err);
  const combined = [
    message,
    ...[err?.stdout, err?.stderr, err?.message].map((v) => stripAnsi(v || '')),
  ].join('\n');

  if (isUnauthenticatedError(err)) {
    return { kind: 'unauthenticated', message };
  }
  if (isEligibilityError(err)) {
    return {
      kind: /location|country|region/i.test(combined) ? 'ineligible_location' : 'ineligible',
      message,
    };
  }
  if (
    err?.killed ||
    err?.code === 'ETIMEDOUT' ||
    err?.signal === 'SIGTERM' ||
    /请求超时|timed out|timeout/i.test(message)
  ) {
    return { kind: 'timeout', message };
  }
  return { kind: 'transient', message };
}

export function readAgySettings(profile = null) {
  const { agySettingsFile } = resolveProfilePaths(profile);
  try {
    if (!existsSync(agySettingsFile)) {
      settingsCache.delete(agySettingsFile);
      return { ...DEFAULT_SETTINGS };
    }
    const stat = statSync(agySettingsFile);
    const cached = settingsCache.get(agySettingsFile);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.value;
    }
    const data = JSON.parse(readFileSync(agySettingsFile, 'utf8'));
    const value = {
      activeModel:
        typeof data?.model === 'string' && data.model.trim()
          ? data.model.trim()
          : DEFAULT_SETTINGS.activeModel,
      useG1Credits: Boolean(data?.useG1Credits),
    };
    settingsCache.set(agySettingsFile, { mtimeMs: stat.mtimeMs, size: stat.size, value });
    return value;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function updateAgySettings(profile = null, patch = {}, availableModels = []) {
  const { model, useG1Credits } = patch || {};
  const hasModel = model !== undefined;
  const hasG1 = useG1Credits !== undefined;
  if (!hasModel && !hasG1) {
    throw new HttpError(400, '请提供要修改的设置项（model 或 useG1Credits）');
  }

  let resolvedModelLabel;
  if (hasModel) {
    if (typeof model !== 'string' || !model.trim()) {
      throw new HttpError(400, 'model 必须为非空字符串');
    }
    const liveModels = Array.isArray(availableModels) ? availableModels : [];
    if (liveModels.length === 0) {
      throw new HttpError(503, '模型列表尚未加载，请先刷新后再切换模型');
    }
    const trimmed = model.trim();
    const matched = liveModels.find((m) => m && (m.label === trimmed || m.id === trimmed));
    if (!matched) {
      throw new HttpError(400, `模型「${trimmed}」不在当前账号可用列表中`);
    }
    resolvedModelLabel = matched.label;
  }

  if (hasG1 && typeof useG1Credits !== 'boolean') {
    throw new HttpError(400, 'useG1Credits 必须为布尔值');
  }

  if (profile && !profile.isPrimary) {
    ensureProfileHomeDir(profile);
  }
  const { agySettingsFile } = resolveProfilePaths(profile);

  let current = {};
  if (existsSync(agySettingsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(agySettingsFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('settings.json is not a JSON object');
      }
      current = parsed;
    } catch (err) {
      throw new HttpError(500, `读取 settings.json 失败：${err?.message || err}`);
    }
  }

  const next = { ...current };
  if (hasModel) next.model = resolvedModelLabel;
  if (hasG1) next.useG1Credits = useG1Credits;

  writeFileAtomically(agySettingsFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  settingsCache.delete(agySettingsFile);
  return readAgySettings(profile);
}

export async function extractEmailFromLog(logPath) {
  try {
    const content = await readFile(logPath, 'utf8');
    const m1 = content.match(/OAuth:\s*authenticated successfully as\s+([^\s,]+@[^\s,]+)/i);
    if (m1?.[1]) return m1[1].trim();
    const m2 = content.match(/applyAuthResult:\s*email=([^,\s]+@[^,\s]+)/i);
    if (m2?.[1]) return m2[1].trim();
  } catch {
    // Log may be missing or unreadable.
  }
  return null;
}

export function parseAgyModelsOutput(stdout) {
  const cleaned = stripAnsi(stdout);
  const seen = new Set();
  const models = [];

  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line || /^fetching available models/i.test(line)) continue;
    const match = line.match(/^([a-z0-9][a-z0-9._-]+)\s+(.+)$/i);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!id || !label || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label });
  }

  return models;
}

export function parseConversationsListOutput(stdout) {
  const cleaned = stripAnsi(stdout);
  let totalCount = 0;
  let totalSizeText = '0 B';
  let totalSizeBytes = 0;
  const conversations = [];

  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;

    const headerMatch = line.match(
      /^Saved conversations:\s*(\d+)\s*\(total\s+([0-9.]+\s*(?:B|KB|MB|GB|TB))\)/i
    );
    if (headerMatch) {
      totalCount = Number(headerMatch[1]) || 0;
      totalSizeText = headerMatch[2].trim();
      totalSizeBytes = parseSizeBytes(totalSizeText);
      continue;
    }

    if (/^No saved conversations\.?$/i.test(line) || /^ID\s+SIZE\s+MODIFIED/i.test(line)) {
      continue;
    }

    const rowMatch = line.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+([0-9.]+\s*(?:B|KB|MB|GB|TB))\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)(?:\s+(.*))?$/i
    );
    if (!rowMatch) continue;

    const sizeText = rowMatch[2].trim();
    conversations.push({
      id: rowMatch[1],
      sizeText,
      sizeBytes: parseSizeBytes(sizeText),
      modified: rowMatch[3].trim(),
      listStatus: rowMatch[4].trim(),
      title: (rowMatch[5] || '').trim(),
    });
  }

  if (totalCount === 0 && conversations.length > 0) {
    totalCount = conversations.length;
    totalSizeBytes = conversations.reduce((acc, c) => acc + (c.sizeBytes || 0), 0);
  }

  return { totalCount, totalSizeText, totalSizeBytes, conversations };
}

function parseAgyJsonCommand(stdout, cmdName) {
  const jsonStart = stdout.indexOf('{');
  if (jsonStart === -1) {
    const snippet = stripAnsi(stdout).trim().slice(0, 200);
    throw new Error(snippet || `agy /${cmdName} returned no JSON payload`);
  }
  const parsed = JSON.parse(stdout.slice(jsonStart));
  if (parsed?.status !== 'SUCCESS' || !parsed?.command?.data) {
    const detail = parsed?.error || parsed?.response || '';
    throw new Error(
      `Unexpected agy /${cmdName} status: ${parsed?.status || 'unknown'}${
        detail ? ` (${String(detail).slice(0, 180)})` : ''
      }`
    );
  }
  return parsed.command.data;
}

export async function fetchUsageRaw(profile = null, { priority = 'normal' } = {}) {
  const paths = resolveProfilePaths(profile);
  try {
    const { stdout } = await runAgyCli(
      ['-p', '/usage', '--output-format', 'json', '--print-timeout', '25s'],
      { profile, logFile: paths.logFiles.usage, timeoutMs: 30_000, keepLog: true, priority }
    );
    const data = parseAgyJsonCommand(stdout, 'usage');
    if (!Array.isArray(data.groups)) {
      throw new Error('Unexpected agy /usage payload: missing groups');
    }
    const accountEmail = await extractEmailFromLog(paths.logFiles.usage);
    return {
      groups: data.groups,
      description: data.description || '',
      accountEmail,
    };
  } catch (err) {
    if (err && typeof err === 'object' && !err.accountEmail) {
      const email = await extractEmailFromLog(paths.logFiles.usage);
      if (email) err.accountEmail = email;
    }
    throw err;
  } finally {
    await rm(paths.logFiles.usage, { force: true }).catch(() => {});
  }
}

export async function fetchAvailableModels(profile = null, { priority = 'normal' } = {}) {
  const paths = resolveProfilePaths(profile);
  const { stdout } = await runAgyCli(['models'], {
    profile,
    logFile: paths.logFiles.models,
    timeoutMs: 25_000,
    priority,
  });
  return parseAgyModelsOutput(stdout);
}

export async function fetchAiCredits(profile = null, { priority = 'normal' } = {}) {
  const paths = resolveProfilePaths(profile);
  const { stdout } = await runAgyCli(
    ['-p', '/credits', '--output-format', 'json', '--print-timeout', '15s'],
    { profile, logFile: paths.logFiles.credits, timeoutMs: 20_000, priority }
  );
  const data = parseAgyJsonCommand(stdout, 'credits');
  return {
    remainingCredits: Number.isFinite(Number(data.remaining_credits))
      ? Number(data.remaining_credits)
      : 0,
    upgradeUri: typeof data.upgrade_uri === 'string' ? data.upgrade_uri : '',
    fetchedAt: new Date().toISOString(),
  };
}

const WAKEUP_CWD_NAME = 'beszel-agy-wakeup-cwd';

function ensureWakeupCwd() {
  const dir = path.join(tmpdir(), WAKEUP_CWD_NAME);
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
    // Best-effort directory scan.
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
      // Ignore pragma restrictions if any.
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

function assertWakeupJsonOk(rawStdout) {
  const jsonStart = rawStdout.indexOf('{');
  const jsonEnd = rawStdout.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) return;
  try {
    const parsed = JSON.parse(rawStdout.slice(jsonStart, jsonEnd + 1));
    if (parsed?.status === 'ERROR' || parsed?.error) {
      throw new Error(String(parsed?.error || 'agy 请求返回错误状态'));
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    for (const line of rawStdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const item = JSON.parse(trimmed);
        if (item?.status === 'ERROR' || item?.error) {
          throw new Error(String(item?.error || 'agy 请求返回错误状态'));
        }
      } catch (innerErr) {
        if (!(innerErr instanceof SyntaxError)) throw innerErr;
      }
    }
  }
}

/**
 * Send a minimal single-turn prompt to start/unlock a quota pool timer, discard the reply,
 * and always delete the temporary conversation record afterwards (on both success and failure).
 */
export async function sendWarmupPing(
  profile = null,
  { pool = 'gemini', availableModels = [], priority = 'normal' } = {}
) {
  const model = selectLightestPoolModel(pool, availableModels);
  const paths = resolveProfilePaths(profile);
  const wakeupCwd = ensureWakeupCwd();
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
        logFile: paths.logFiles.wakeup,
        timeoutMs: 35_000,
        keepLog: true,
        cwd: wakeupCwd,
        priority,
      }
    );
    rawStdout = String(res?.stdout || '');
    rawStderr = String(res?.stderr || '');
    assertWakeupJsonOk(rawStdout);
    return {
      ok: true,
      pool,
      modelId: model.id,
      modelLabel: model.label,
    };
  } catch (err) {
    rawStdout = rawStdout || String(err?.stdout || '');
    rawStderr = rawStderr || String(err?.stderr || '');
    throw err;
  } finally {
    const cleanupIds = new Set();
    for (const id of extractConversationIdsFromText(rawStdout)) cleanupIds.add(id);
    for (const id of extractConversationIdsFromText(rawStderr)) cleanupIds.add(id);

    try {
      if (existsSync(paths.logFiles.wakeup)) {
        const logText = await readFile(paths.logFiles.wakeup, 'utf8');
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

    await rm(paths.logFiles.wakeup, { force: true }).catch(() => {});

    const cleanList = [...cleanupIds].filter((id) => UUID_RE.test(id));
    if (cleanList.length > 0) {
      await runAgyCli(['conversations', 'clean', '--yes', ...cleanList], {
        profile,
        logFile: paths.logFiles.compact,
        timeoutMs: 15_000,
        priority,
      }).catch(() => {});
    }
  }
}
