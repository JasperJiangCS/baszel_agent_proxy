import crypto from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function envInt(name, fallback, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.trunc(n) : fallback;
}

export const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIMARY_HOME_DIR = process.env.PRIMARY_HOME_DIR || process.env.HOME || homedir();
const AGY_DATA_DIR = process.env.AGY_DATA_DIR || join(PRIMARY_HOME_DIR, '.gemini', 'antigravity-cli');

export const config = {
  listenHost: process.env.LISTEN_HOST || '127.0.0.1',
  listenPort: envInt('LISTEN_PORT', 8090, 1),
  upstreamHost: process.env.UPSTREAM_HOST || '127.0.0.1',
  upstreamPort: envInt('UPSTREAM_PORT', 8091, 1),

  agyBin: process.env.AGY_BIN || join(PRIMARY_HOME_DIR, '.local', 'bin', 'agy'),
  primaryHomeDir: PRIMARY_HOME_DIR,
  profilesDir: process.env.PROFILES_DIR || join(APP_ROOT, 'profiles'),
  profilesFile: process.env.PROFILES_FILE || join(APP_ROOT, 'profiles.json'),
  maxProfiles: envInt('MAX_PROFILES', 20, 1),
  profileStaggerMs: envInt('PROFILE_STAGGER_MS', 1_500, 0),

  agyDataDir: AGY_DATA_DIR,
  agySettingsFile: process.env.AGY_SETTINGS_FILE || join(AGY_DATA_DIR, 'settings.json'),
  conversationsDb: process.env.CONVERSATIONS_DB || join(AGY_DATA_DIR, 'conversation_summaries.db'),
  cacheFile: process.env.CACHE_FILE || join(APP_ROOT, 'cache.json'),
  historyFile: process.env.HISTORY_FILE || join(APP_ROOT, 'history.jsonl'),
  wakeupStateFile: process.env.WAKEUP_STATE_FILE || join(APP_ROOT, 'wakeup-state.json'),
  sub2apiUrl: (process.env.SUB2API_URL || 'http://127.0.0.1:18080/api/v1').replace(/\/+$/, ''),

  pollIntervalMs: envInt('POLL_INTERVAL_MS', 300_000, 10_000),
  retryIntervalMs: 60_000,
  manualCooldownMs: envInt('MANUAL_COOLDOWN_MS', 15_000, 0),
  autoPollFreshMs: envInt('AUTO_POLL_FRESH_MS', 60_000, 0),
  ineligibleBackoffMs: envInt('INELIGIBLE_BACKOFF_MS', 60 * 60_000, 60_000),
  dedupVerifyIntervalMs: envInt('DEDUP_VERIFY_INTERVAL_MS', 60 * 60_000, 0),
  manualWakeupCooldownMs: envInt('MANUAL_WAKEUP_COOLDOWN_MS', 30_000, 0),
  autoWeeklyWakeupCooldownMs: envInt('AUTO_WEEKLY_WAKEUP_COOLDOWN_MS', 6 * 24 * 60 * 60_000, 0),
  autoWeeklyWakeupRetryMs: envInt('AUTO_WEEKLY_WAKEUP_RETRY_MS', 6 * 60 * 60_000, 0),
  autoWeeklyWakeupJitterMinMs: envInt('AUTO_WEEKLY_WAKEUP_JITTER_MIN_MS', 2 * 60_000, 0),
  autoWeeklyWakeupJitterMaxMs: envInt('AUTO_WEEKLY_WAKEUP_JITTER_MAX_MS', 15 * 60_000, 0),
  authCacheTtlMs: 60_000,
  authCacheMaxSize: 100,
  historyRetentionMs: 8 * 24 * 60 * 60 * 1000,
  historyPruneThreshold: 50,
  agentsCacheTtlMs: 15_000,

  loginSessionTtlMs: envInt('LOGIN_SESSION_TTL_MS', 5 * 60_000, 30_000),
  loginUrlWaitMs: 15_000,
  loginExchangeWaitMs: 30_000,
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeEmail(email) {
  return typeof email === 'string' && email.trim() ? email.trim().toLowerCase() : '';
}

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

/**
 * Build a minimal, isolated process environment for `agy`.
 * Disables D-Bus session bus so gnome-keyring / Secret Service is never shared across profiles.
 */
export function agySpawnEnv(profileOrExtra = null, maybeExtra) {
  const isProfile =
    profileOrExtra &&
    typeof profileOrExtra === 'object' &&
    ('homeDir' in profileOrExtra || 'isPrimary' in profileOrExtra);
  const profile = isProfile ? profileOrExtra : null;
  const extra =
    maybeExtra !== undefined
      ? maybeExtra && typeof maybeExtra === 'object'
        ? maybeExtra
        : {}
      : !isProfile && profileOrExtra && typeof profileOrExtra === 'object'
        ? profileOrExtra
        : {};

  const homeDir = profile?.homeDir || config.primaryHomeDir;
  return {
    HOME: homeDir,
    PATH: process.env.PATH || `${PRIMARY_HOME_DIR}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
    DBUS_SESSION_BUS_ADDRESS: 'disabled:',
    XDG_CONFIG_HOME: `${homeDir}/.config`,
    XDG_CACHE_HOME: `${homeDir}/.cache`,
    XDG_DATA_HOME: `${homeDir}/.local/share`,
    ...extra,
  };
}

export function stripAnsi(str) {
  return String(str || '')
    // eslint-disable-next-line no-control-regex -- ANSI escape sequences start with ESC.
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\r/g, '\n');
}

export function parseSizeBytes(sizeText) {
  const m = String(sizeText || '')
    .trim()
    .match(/^([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB|TB)$/i);
  if (!m) return 0;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return 0;
  const multipliers = {
    B: 1,
    KB: 1024,
    MB: 1024 * 1024,
    GB: 1024 * 1024 * 1024,
    TB: 1024 * 1024 * 1024 * 1024,
  };
  return Math.round(val * (multipliers[m[2].toUpperCase()] || 1));
}

export function round4(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 10_000) / 10_000;
}

export function writeFileAtomically(filePath, content, { mode } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const opts = Buffer.isBuffer(content) ? {} : { encoding: 'utf8' };
    if (mode !== undefined) opts.mode = mode;
    writeFileSync(tmpFile, content, opts);
    if (mode !== undefined) {
      chmodSync(tmpFile, mode);
    }
    renameSync(tmpFile, filePath);
  } catch (err) {
    try {
      rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}
