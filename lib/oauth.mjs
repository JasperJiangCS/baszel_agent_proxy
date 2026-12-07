import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { extractEmailFromLog } from './agy-cli.mjs';
import { HttpError, agySpawnEnv, config } from './config.mjs';
import { ensureProfileHomeDir, resolveProfilePaths } from './profiles.mjs';

const OAUTH_URL_RE = /https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s]+/;

let loginSession = null;

function sanitizeOutput(text) {
  return String(text || '')
    .replace(/https?:\/\/[^\s]+/gi, '[URL]')
    .replace(/[A-Za-z0-9_~-]{24,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

export function isLoginSubmitting(profileId = 'primary') {
  return Boolean(loginSession && loginSession.profileId === profileId && loginSession.submitting);
}

export function getLoginStatus(profileId = 'primary', accountEmail = null) {
  const active = Boolean(loginSession && loginSession.profileId === profileId);
  return {
    active,
    profileId,
    sessionId: active ? loginSession.id : null,
    authUrl: active ? loginSession.authUrl : null,
    expiresAt:
      active && loginSession.expiresAt ? new Date(loginSession.expiresAt).toISOString() : null,
    submitting: active ? Boolean(loginSession.submitting) : false,
    accountEmail: accountEmail || null,
  };
}

export function cleanupLoginSession(onlyProfileId = null) {
  if (onlyProfileId && loginSession && loginSession.profileId !== onlyProfileId) {
    return;
  }
  const session = loginSession;
  loginSession = null;
  if (session) {
    if (session.timeoutTimer) {
      clearTimeout(session.timeoutTimer);
      session.timeoutTimer = null;
    }
    const child = session.child;
    if (child && child.exitCode === null && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already exited.
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
        }
      }, 2_000).unref?.();
    }
    if (session.loginLogFile) {
      rm(session.loginLogFile, { force: true }).catch(() => {});
    }
  }
}

export async function startLoginSession(profile = null) {
  if (loginSession?.submitting) {
    throw new HttpError(409, '正在验证授权码，请稍候');
  }
  if (loginSession) {
    cleanupLoginSession();
  }

  if (profile && !profile.isPrimary) {
    ensureProfileHomeDir(profile);
  }

  const paths = resolveProfilePaths(profile);
  const loginLogFile = paths.logFiles.login;
  await rm(loginLogFile, { force: true }).catch(() => {});

  const child = spawn(config.agyBin, ['acp', '--login', '--log-file', loginLogFile], {
    env: agySpawnEnv(profile, { SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22' }),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});

  const authUrl = await new Promise((resolve, reject) => {
    let buffer = '';
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(waitTimer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const fail = (message) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
      rm(loginLogFile, { force: true }).catch(() => {});
      reject(new HttpError(500, message));
    };

    const onData = (chunk) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      if (buffer.length > 32 * 1024) buffer = buffer.slice(-16 * 1024);
      const match = buffer.match(OAUTH_URL_RE);
      if (match?.[0]) {
        settled = true;
        cleanupListeners();
        resolve(match[0]);
      }
    };

    const waitTimer = setTimeout(() => fail('等待生成 Google 登录链接超时'), config.loginUrlWaitMs);
    waitTimer.unref?.();

    const onError = (err) => fail(`启动 agy 登录进程失败：${err?.message || err}`);
    const onClose = (code) =>
      fail(sanitizeOutput(buffer) || `agy 登录进程提前退出（code=${code ?? 'null'}）`);

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', onError);
    child.on('close', onClose);
  });

  const sessionId = crypto.randomUUID();
  const expiresAt = Date.now() + config.loginSessionTtlMs;

  const session = {
    id: sessionId,
    profileId: paths.id,
    profileLabel: profile?.label || paths.id,
    loginLogFile,
    child,
    authUrl,
    expiresAt,
    submitting: false,
    timeoutTimer: null,
  };

  session.timeoutTimer = setTimeout(() => {
    if (loginSession?.id === sessionId && !loginSession.submitting) {
      cleanupLoginSession();
    }
  }, config.loginSessionTtlMs);
  session.timeoutTimer.unref?.();

  child.on('exit', () => {
    if (loginSession?.id === sessionId && !loginSession.submitting) {
      cleanupLoginSession();
    }
  });

  loginSession = session;

  return {
    sessionId,
    profileId: paths.id,
    profileLabel: session.profileLabel,
    authUrl,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

export async function submitLoginCode(profileId, sessionId, rawCode, onSuccessRefresh) {
  if (!loginSession || loginSession.id !== sessionId || loginSession.profileId !== profileId) {
    throw new HttpError(400, '登录会话已过期或已切换账号，请重新获取登录链接');
  }
  if (loginSession.submitting) {
    throw new HttpError(409, '正在验证授权码，请稍候');
  }

  const code = String(rawCode || '')
    .trim()
    .replace(/[\r\n]+/g, '');
  if (!code) {
    throw new HttpError(400, '请粘贴授权码或完整回调链接');
  }

  const session = loginSession;
  session.submitting = true;
  if (session.timeoutTimer) {
    clearTimeout(session.timeoutTimer);
    session.timeoutTimer = null;
  }

  const child = session.child;
  if (child.exitCode !== null) {
    cleanupLoginSession();
    throw new HttpError(400, '登录进程已关闭，请重新生成登录链接');
  }

  const result = await new Promise((resolve) => {
    let postOutput = '';
    let timedOut = false;
    let settled = false;

    const appendOutput = (chunk) => {
      postOutput += chunk.toString('utf8');
      if (postOutput.length > 16 * 1024) postOutput = postOutput.slice(-16 * 1024);
    };

    const cleanupListeners = () => {
      clearTimeout(exchangeTimer);
      child.stdout.off('data', appendOutput);
      child.stderr.off('data', appendOutput);
      child.off('close', onClose);
      child.off('error', onError);
    };

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve({ exitCode, postOutput, timedOut });
    };

    const exchangeTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      finish(1);
    }, config.loginExchangeWaitMs);
    exchangeTimer.unref?.();

    const onClose = (exitCode) => finish(exitCode);
    const onError = (err) => {
      appendOutput(err?.message || String(err));
      finish(1);
    };

    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.on('close', onClose);
    child.on('error', onError);

    try {
      child.stdin.write(`${code}\n`);
      child.stdin.end();
    } catch (err) {
      appendOutput(err?.message || String(err));
      finish(1);
    }
  });

  const newEmail = await extractEmailFromLog(session.loginLogFile);
  cleanupLoginSession();

  if (result.exitCode === 0 && !result.timedOut) {
    const refreshedSnapshot = await onSuccessRefresh(newEmail);
    return {
      ok: true,
      profileId,
      accountEmail: refreshedSnapshot.accountEmail,
      usage: refreshedSnapshot,
    };
  }

  throw new HttpError(
    400,
    result.timedOut
      ? '验证授权码超时，请重新生成登录链接再试'
      : sanitizeOutput(result.postOutput) || '授权码无效、已过期或网络错误，请重新生成链接再试'
  );
}
