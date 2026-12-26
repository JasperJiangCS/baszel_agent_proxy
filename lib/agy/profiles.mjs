import crypto from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { HttpError, config, writeFileAtomically } from '../config.mjs';

export const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function getPrivateRuntimeDir() {
  const dir = path.join(path.dirname(config.cacheFile), '.runtime');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort hardening.
  }
  return dir;
}

export function createPrivateLogFile(prefix, id) {
  const dir = getPrivateRuntimeDir();
  const safeId = PROFILE_ID_RE.test(String(id || '')) ? String(id) : 'primary';
  const filePath = path.join(dir, `${prefix}-${safeId}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.log`);
  const fd = openSync(filePath, 'wx', 0o600);
  closeSync(fd);
  return filePath;
}

export function validateProfileId(rawId) {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!PROFILE_ID_RE.test(id)) throw new HttpError(400, '无效的 Profile ID');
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
  const isPrimary = Boolean(!profile || profile.id === 'primary');
  const id = profile?.id && PROFILE_ID_RE.test(profile.id) ? profile.id : 'primary';
  const homeDir = profile?.homeDir || config.primaryHomeDir;
  const useConfiguredPrimary = isPrimary && homeDir === config.primaryHomeDir;

  const agyDataDir = useConfiguredPrimary
    ? config.agyDataDir
    : path.join(homeDir, '.gemini', 'antigravity-cli');
  const agySettingsFile = useConfiguredPrimary
    ? config.agySettingsFile
    : path.join(agyDataDir, 'settings.json');
  const conversationsDb = useConfiguredPrimary
    ? config.conversationsDb
    : path.join(agyDataDir, 'conversation_summaries.db');
  const tokenFile = path.join(agyDataDir, 'antigravity-oauth-token');
  const runtimeDir = path.join(path.dirname(config.cacheFile), '.runtime');

  return {
    id,
    isPrimary,
    homeDir,
    agyDataDir,
    agySettingsFile,
    conversationsDb,
    tokenFile,
    runtimeDir,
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
    // Only id === 'primary' is allowed to be primary; prevents multi-primary state corruption.
    const isPrimary = id === 'primary';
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
      { id: 'primary', label: '主账号', isPrimary: true, homeDir: primaryHomeDir, createdAt: nowIso },
      account2,
    ];
    save();
  }

  function load() {
    if (!existsSync(profilesFile)) {
      seedDefaults();
      return;
    }

    try {
      chmodSync(profilesFile, 0o600);
    } catch {
      // Ignore chmod error if not file owner.
    }
    let rawText;
    let parsed;
    try {
      rawText = readFileSync(profilesFile, 'utf8');
      parsed = JSON.parse(rawText);
    } catch (err) {
      // Never silently overwrite a corrupt profiles.json and orphan sub-profile credentials.
      const backupPath = `${profilesFile}.corrupt-${Date.now()}`;
      try {
        renameSync(profilesFile, backupPath);
        chmodSync(backupPath, 0o600);
      } catch {
        // Keep original file untouched if backup rename fails.
      }
      console.error(`[profiles] corrupt profiles.json backed up to ${backupPath}:`, err?.message || err);
      throw new HttpError(500, 'profiles.json 已损坏，已备份原文件并拒绝覆盖');
    }

    const rawList = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.profiles)
        ? parsed.profiles
        : [];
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
    const serialized = `${JSON.stringify({ version: 1, profiles }, null, 2)}\n`;
    if (serialized !== rawText) save();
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
    if (!found) throw new HttpError(404, `未找到 Profile：${id}`);
    return found;
  }

  function nextAvailableId() {
    const used = new Set(profiles.map((p) => p.id));
    let n = 2;
    while (used.has(`account-${n}`) || existsSync(path.join(profilesDir, `account-${n}`))) n++;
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
    if (idx === -1) throw new HttpError(404, `未找到 Profile：${id}`);
    profiles[idx] = { ...profiles[idx], label };
    save();
    return { ...profiles[idx] };
  }

  function remove(rawId) {
    const id = validateProfileId(rawId);
    const idx = profiles.findIndex((p) => p.id === id);
    if (idx === -1) throw new HttpError(404, `未找到 Profile：${id}`);
    const target = profiles[idx];
    if (target.isPrimary || target.id === 'primary') {
      throw new HttpError(400, '主账号 Profile 不可删除');
    }

    const resolvedBase = path.resolve(profilesDir);
    const resolvedHome = path.resolve(target.homeDir);
    if (!resolvedHome.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new HttpError(400, '非法 Profile 目录路径');
    }

    // Delete directory first so a filesystem failure never orphans credentials outside the registry.
    rmSync(resolvedHome, { recursive: true, force: true });
    profiles.splice(idx, 1);
    save();
    return { deletedId: id };
  }

  load();

  return { list, get, require, create, rename, remove };
}
