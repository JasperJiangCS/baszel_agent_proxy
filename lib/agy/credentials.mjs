import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { HttpError, writeFileAtomically } from '../config.mjs';
import { ensureProfileHomeDir, resolveProfilePaths } from './profiles.mjs';

const DEFAULT_SETTINGS = Object.freeze({
  activeModel: 'Orchestrator (Neon)',
  useG1Credits: false,
});

const PROFILE_AUTH_CACHE_FILES = Object.freeze([
  { name: 'acp-auth-state.json', mode: 0o600 },
  { name: 'default_project_id.txt', mode: 0o600 },
]);

const settingsCache = new Map();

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

export function captureProfileAuthBundle(profile) {
  const paths = resolveProfilePaths(profile);
  const tokenBuf = existsSync(paths.tokenFile) ? readFileSync(paths.tokenFile) : null;
  const cacheDir = path.join(paths.agyDataDir, 'cache');
  const cachePayloads = PROFILE_AUTH_CACHE_FILES.map((spec) => {
    const filePath = path.join(cacheDir, spec.name);
    return { ...spec, buf: existsSync(filePath) ? readFileSync(filePath) : null };
  });
  return { tokenBuf, cachePayloads };
}

export function restoreProfileAuthBundle(targetProfile, bundle) {
  if (!bundle) return;
  const dstPaths = resolveProfilePaths(targetProfile);
  if (targetProfile && !targetProfile.isPrimary) ensureProfileHomeDir(targetProfile);
  const dstCacheDir = path.join(dstPaths.agyDataDir, 'cache');
  mkdirSync(dstPaths.agyDataDir, { recursive: true, mode: 0o700 });
  mkdirSync(dstCacheDir, { recursive: true, mode: 0o700 });

  if (bundle.tokenBuf !== null) {
    writeFileAtomically(dstPaths.tokenFile, bundle.tokenBuf, { mode: 0o600 });
  } else {
    rmSync(dstPaths.tokenFile, { force: true });
  }
  for (const item of bundle.cachePayloads) {
    const dstPath = path.join(dstCacheDir, item.name);
    if (item.buf !== null) writeFileAtomically(dstPath, item.buf, { mode: item.mode });
    else rmSync(dstPath, { force: true });
  }
}

export function copyProfileAuthCredentials(sourceProfile, targetProfile) {
  const srcPaths = resolveProfilePaths(sourceProfile);
  const dstPaths = resolveProfilePaths(targetProfile);
  if (srcPaths.tokenFile === dstPaths.tokenFile) return;

  if (!existsSync(srcPaths.tokenFile)) {
    throw new HttpError(400, '源账号缺少登录凭证文件，无法切换');
  }
  const bundle = captureProfileAuthBundle(sourceProfile);
  if (!bundle.tokenBuf || !bundle.tokenBuf.length) {
    throw new HttpError(400, '源账号登录凭证文件为空，无法切换');
  }
  restoreProfileAuthBundle(targetProfile, bundle);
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
    if (!matched) throw new HttpError(400, `模型「${trimmed}」不在当前账号可用列表中`);
    resolvedModelLabel = matched.label;
  }

  if (hasG1 && typeof useG1Credits !== 'boolean') {
    throw new HttpError(400, 'useG1Credits 必须为布尔值');
  }

  if (profile && !profile.isPrimary) ensureProfileHomeDir(profile);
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
