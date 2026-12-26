import { readFile } from 'node:fs/promises';
import { parseSizeBytes, stripAnsi } from '../config.mjs';

const ERROR_TEXT_URL_RE = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/g;
const TRAILING_URL_PUNCT_RE = /[),.;:!?'"\]>]+$/;

export function truncatePreservingUrls(text, maxLen = 1200) {
  const value = String(text || '').trim();
  if (value.length <= maxLen) return value;
  const urls = (value.match(ERROR_TEXT_URL_RE) || []).map((u) => u.replace(TRAILING_URL_PUNCT_RE, ''));
  const longest = urls.reduce((a, b) => (b.length > a.length ? b : a), '');
  if (longest.length >= maxLen) return longest;
  const head = value.slice(0, Math.max(0, maxLen - longest.length - 2)).trimEnd();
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
        // Fall back to text extraction.
      }
    }
  }

  for (const s of sources) {
    const match = s.match(/^error:\s*(.+)$/im);
    if (match?.[1]?.trim()) return truncatePreservingUrls(match[1].trim());
  }

  if (err?.code === 'ENOENT') return '未找到 agy CLI 可执行文件';
  if (err?.code === 'EACCES') return 'agy CLI 无执行权限';
  if (
    err?.killed ||
    err?.timedOut ||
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
  const msg = stripAnsi([err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n'));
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

  if (isUnauthenticatedError(err)) return { kind: 'unauthenticated', message };
  if (isEligibilityError(err)) {
    return {
      kind: /location|country|region/i.test(combined) ? 'ineligible_location' : 'ineligible',
      message,
    };
  }
  if (
    err?.killed ||
    err?.timedOut ||
    err?.code === 'ETIMEDOUT' ||
    err?.signal === 'SIGTERM' ||
    /请求超时|timed out|timeout/i.test(message)
  ) {
    return { kind: 'timeout', message };
  }
  return { kind: 'transient', message };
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

    if (/^No saved conversations\.?$/i.test(line) || /^ID\s+SIZE\s+MODIFIED/i.test(line)) continue;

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

export function parseAgyJsonCommand(stdout, cmdName) {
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

export function assertWakeupJsonOk(rawStdout) {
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
