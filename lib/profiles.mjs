import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { HttpError, config, writeFileAtomically } from './config.mjs';

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function validateProfileId(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!PROFILE_ID_RE.test(id)) {
    throw new HttpError(400, '无效的 Profile ID');
  }
  return id;
}

export function validateProfileLabel(rawLabel) {
  const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
  // eslint-disable-next-line no-control-regex -- Reject ASCII control characters in display names.
  if (!label || label.length > 24 || /[\x00-\x1f\x7f]/.test(label)) {
    throw new HttpError(400, 'Profile 名称需为 1–24 个有效字符');
  }
  return label;
}

export function ensureProfileHomeDir(profile) {
  if (!profile || profile.isPrimary) return;
  mkdirSync(profile.homeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(profile.homeDir, 0o700);
  } catch {
    // Best-effort permission hardening.
  }
}

export function resolveProfilePaths(profile) {
  const isPrimary = Boolean(profile?.isPrimary || !profile || profile.id === 'primary');
  const id = profile?.id && PROFILE_ID_RE.test(profile.id) ? profile.id : 'primary';
  const homeDir = profile?.homeDir || config.primaryHomeDir;

  const agyDataDir =
    isPrimary && process.env.AGY_DATA_DIR
      ? config.agyDataDir
      : path.join(homeDir, '.gemini', 'antigravity-cli');
  const agySettingsFile =
    isPrimary && process.env.AGY_SETTINGS_FILE
      ? config.agySettingsFile
      : path.join(agyDataDir, 'settings.json');
  const conversationsDb =
    isPrimary && process.env.CONVERSATIONS_DB
      ? config.conversationsDb
      : path.join(agyDataDir, 'conversation_summaries.db');
  const tokenFile = path.join(agyDataDir, 'antigravity-oauth-token');

  return {
    id,
    isPrimary,
    homeDir,
    agyDataDir,
    agySettingsFile,
    conversationsDb,
    tokenFile,
    logFiles: {
      usage: `/tmp/beszel-agy-usage-${id}.log`,
      models: `/tmp/beszel-agy-models-${id}.log`,
      login: `/tmp/beszel-agy-login-${id}.log`,
      credits: `/tmp/beszel-agy-credits-${id}.log`,
      conv: `/tmp/beszel-agy-conv-${id}.log`,
      compact: `/tmp/beszel-agy-compact-${id}.log`,
      wakeup: `/tmp/beszel-agy-wakeup-${id}.log`,
    },
  };
}

export function createProfileStore({
  profilesFile = config.profilesFile,
  profilesDir = config.profilesDir,
  primaryHomeDir = config.primaryHomeDir,
  maxProfiles = config.maxProfiles,
} = {}) {
  let profiles = [];

  function save() {
    writeFileAtomically(
      profilesFile,
      `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`,
      { mode: 0o600 }
    );
  }

  function normalizeLoadedProfile(item) {
    if (!item || typeof item !== 'object') return null;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!PROFILE_ID_RE.test(id)) return null;
    const isPrimary = id === 'primary' || Boolean(item.isPrimary);
    const label =
      typeof item.label === 'string' && item.label.trim()
        ? item.label.trim().slice(0, 24)
        : isPrimary
          ? '主账号'
          : id;
    const homeDir = isPrimary ? primaryHomeDir : path.join(profilesDir, id);
    const createdAt =
      typeof item.createdAt === 'string' && item.createdAt
        ? item.createdAt
        : new Date().toISOString();
    return { id, label, isPrimary, homeDir, createdAt };
  }

  function seedDefaults() {
    const nowIso = new Date().toISOString();
    const account2 = {
      id: 'account-2',
      label: '副账号',
      isPrimary: false,
      homeDir: path.join(profilesDir, 'account-2'),
      createdAt: nowIso,
    };
    ensureProfileHomeDir(account2);
    profiles = [
      {
        id: 'primary',
        label: '主账号',
        isPrimary: true,
        homeDir: primaryHomeDir,
        createdAt: nowIso,
      },
      account2,
    ];
    save();
  }

  function load() {
    if (!existsSync(profilesFile)) {
      seedDefaults();
      return;
    }

    let rawList = [];
    try {
      const parsed = JSON.parse(readFileSync(profilesFile, 'utf8'));
      rawList = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.profiles)
          ? parsed.profiles
          : [];
    } catch {
      rawList = [];
    }

    const seen = new Set();
    const normalized = [];
    for (const item of rawList) {
      const entry = normalizeLoadedProfile(item);
      if (!entry || seen.has(entry.id)) continue;
      seen.add(entry.id);
      normalized.push(entry);
    }

    if (!seen.has('primary')) {
      normalized.unshift({
        id: 'primary',
        label: '主账号',
        isPrimary: true,
        homeDir: primaryHomeDir,
        createdAt: new Date().toISOString(),
      });
    } else {
      normalized.sort((a, b) => (a.isPrimary === b.isPrimary ? 0 : a.isPrimary ? -1 : 1));
    }

    profiles = normalized;
    for (const p of profiles) {
      if (!p.isPrimary) ensureProfileHomeDir(p);
    }
    save();
  }

  function list() {
    return profiles.map((p) => ({ ...p }));
  }

  function get(rawId) {
    const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : 'primary';
    const found = profiles.find((p) => p.id === id);
    return found ? { ...found } : null;
  }

  function require(rawId) {
    const id = validateProfileId(rawId);
    const found = get(id);
    if (!found) {
      throw new HttpError(404, `未找到 Profile：${id}`);
    }
    return found;
  }

  function nextAvailableId() {
    const used = new Set(profiles.map((p) => p.id));
    let n = 2;
    while (used.has(`account-${n}`)) {
      n++;
    }
    return `account-${n}`;
  }

  function create(rawLabel) {
    const label = validateProfileLabel(rawLabel);
    if (profiles.length >= maxProfiles) {
      throw new HttpError(400, `最多支持 ${maxProfiles} 个账号 Profile`);
    }
    const id = nextAvailableId();
    const profile = {
      id,
      label,
      isPrimary: false,
      homeDir: path.join(profilesDir, id),
      createdAt: new Date().toISOString(),
    };
    ensureProfileHomeDir(profile);
    profiles.push(profile);
    save();
    return { ...profile };
  }

  function rename(rawId, rawLabel) {
    const id = validateProfileId(rawId);
    const label = validateProfileLabel(rawLabel);
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new HttpError(404, `未找到 Profile：${id}`);
    }
    profiles[idx] = { ...profiles[idx], label };
    save();
    return { ...profiles[idx] };
  }

  function remove(rawId) {
    const id = validateProfileId(rawId);
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) {
      throw new HttpError(404, `未找到 Profile：${id}`);
    }
    const target = profiles[idx];
    if (target.isPrimary || target.id === 'primary') {
      throw new HttpError(400, '主账号 Profile 不可删除');
    }

    const resolvedBase = path.resolve(profilesDir);
    const resolvedHome = path.resolve(target.homeDir);
    if (!resolvedHome.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new HttpError(400, '非法 Profile 目录路径');
    }

    profiles.splice(idx, 1);
    save();
    rmSync(resolvedHome, { recursive: true, force: true });
    return { deletedId: id };
  }

  load();

  return {
    list,
    get,
    require,
    create,
    rename,
    remove,
  };
}
