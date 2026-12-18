import http from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import { HttpError, config } from './lib/config.mjs';
import {
  acknowledgeCodexReset,
  getCodexUsage,
  invalidateCodexAccounts,
  resetCodexQuota,
  setCodexScheduling,
  startCodexQuotaSampling,
  sub2apiRequest,
  updateCodexWakeupConfig,
  wakeupCodexAccount,
} from './lib/codex-usage.mjs';
import { createProfileStore } from './lib/profiles.mjs';
import { cleanupAllTempLogs } from './lib/agy-cli.mjs';
import { createHistoryStore } from './lib/history.mjs';
import { createWakeupStore } from './lib/wakeup.mjs';
import { createAgyService } from './lib/agy-service.mjs';
import { runConversationsCompact } from './lib/agents.mjs';
import {
  cleanupLoginSession,
  getLoginStatus,
  startLoginSession,
  submitLoginCode,
} from './lib/oauth.mjs';
import {
  attachUpgradeProxy,
  proxyHttp,
  readJsonBody,
  requireBeszelSession,
  sendJson,
  verifyPocketBaseToken,
} from './lib/proxy.mjs';

const STATIC_ASSETS = new Map([
  ['/_agy/widget.js', { url: new URL('./public/widget.js', import.meta.url), type: 'application/javascript; charset=utf-8' }],
  ['/_agy/api.js', { url: new URL('./public/api.js', import.meta.url), type: 'application/javascript; charset=utf-8' }],
  ['/_agy/models.js', { url: new URL('./public/models.js', import.meta.url), type: 'application/javascript; charset=utf-8' }],
  ['/_agy/views.js', { url: new URL('./public/views.js', import.meta.url), type: 'application/javascript; charset=utf-8' }],
  ['/_agy/codex.js', { url: new URL('./public/codex.js', import.meta.url), type: 'application/javascript; charset=utf-8' }],
  ['/_agy/styles.css', { url: new URL('./public/styles.css', import.meta.url), type: 'text/css; charset=utf-8' }],
]);

const profileStore = createProfileStore();
const historyStore = createHistoryStore(config.historyFile);
const wakeupStore = createWakeupStore(config.wakeupStateFile);
const agyService = createAgyService({ profileStore, historyStore, wakeupStore });

function extractProfileId(url, body = null, fallback = '') {
  return (
    (typeof body?.profileId === 'string' && body.profileId.trim()) ||
    url.searchParams.get('profile') ||
    fallback
  );
}

function resolveTargetProfile(url, body = null) {
  return profileStore.require(extractProfileId(url, body, 'primary'));
}

function sub2apiAdminUrl() {
  try {
    const url = new URL(process.env.SUB2API_ADMIN_URL);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // Omit the link until a reachable address is configured.
  }
  return null;
}

async function recoverCodexAccount(body) {
  const { accountId, kind } = body || {};
  if (
    typeof accountId !== 'string' ||
    !/^[1-9]\d*$/.test(accountId) ||
    !['error', 'rate-limit', 'temporary-pause', 'overload'].includes(kind)
  ) {
    throw new HttpError(400, '需要指定账号和恢复操作');
  }

  const accountPath = `/admin/accounts/${accountId}`;
  const account = await sub2apiRequest(accountPath, '暂时无法核实账号状态');
  const recoveryFields = {
    'rate-limit': account.rate_limit_reset_at,
    'temporary-pause': account.temp_unschedulable_until,
    overload: account.overload_until,
  };
  const readyForRecovery =
    kind === 'error'
      ? account.status === 'error'
      : account.status === 'active' && Date.parse(recoveryFields[kind]) > Date.now();
  if (account.platform !== 'openai' || account.type !== 'oauth' || !readyForRecovery) {
    invalidateCodexAccounts();
    throw new HttpError(409, '账号状态已经变化，已刷新当前状态');
  }

  try {
    await sub2apiRequest(`${accountPath}/clear-error`, '未能确认账号已恢复，请刷新后核对', {
      method: 'POST',
    });
    return { accountId };
  } finally {
    invalidateCodexAccounts();
  }
}

const API_ROUTES = [
  ...['usage', 'refresh'].map((action) => ({
    method: action === 'refresh' ? 'POST' : 'GET',
    path: `/_agy/codex/${action}`,
    auth: 'session',
    handler: async (req, url) => {
      const detail = url.searchParams.get('detail') === '1';
      const usage = await getCodexUsage({
        accountId: url.searchParams.get('account'),
        detail,
        force: action === 'refresh',
      });
      return detail ? { ...usage, adminUrl: sub2apiAdminUrl() } : usage;
    },
  })),
  {
    method: 'POST',
    path: '/_agy/codex/scheduling',
    auth: 'admin',
    handler: async (req) => setCodexScheduling(await readJsonBody(req)),
  },
  {
    method: 'POST',
    path: '/_agy/codex/recovery',
    auth: 'admin',
    handler: async (req) => recoverCodexAccount(await readJsonBody(req)),
  },
  {
    method: 'POST',
    path: '/_agy/codex/reset',
    auth: 'admin',
    handler: async (req) => resetCodexQuota(await readJsonBody(req)),
  },
  {
    method: 'POST',
    path: '/_agy/codex/reset-ack',
    auth: 'admin',
    handler: async (req) => acknowledgeCodexReset(await readJsonBody(req)),
  },
  {
    method: 'POST',
    path: '/_agy/codex/wakeup',
    auth: 'admin',
    handler: async (req) => {
      const body = await readJsonBody(req);
      return wakeupCodexAccount({ accountId: body?.accountId, trigger: 'manual' });
    },
  },
  {
    method: 'POST',
    path: '/_agy/codex/wakeup/config',
    auth: 'admin',
    handler: async (req) => {
      const body = await readJsonBody(req);
      return updateCodexWakeupConfig({ enabled: body?.enabled });
    },
  },
  {
    method: 'GET',
    path: '/_agy/usage',
    auth: true,
    handler: async (req, url) => agyService.getProfileUsagePayload(resolveTargetProfile(url)),
  },
  {
    method: 'POST',
    path: '/_agy/refresh',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.refreshProfileUsage(resolveTargetProfile(url, body));
    },
  },
  {
    method: 'GET',
    path: '/_agy/details',
    auth: true,
    handler: async (req, url) =>
      agyService.getProfileDetails(resolveTargetProfile(url), {
        fresh: url.searchParams.get('fresh') === '1',
      }),
  },
  {
    method: 'POST',
    path: '/_agy/wakeup',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      const profile = resolveTargetProfile(url, body);
      const pool = typeof body?.pool === 'string' && body.pool.trim() ? body.pool.trim() : 'gemini';
      return agyService.triggerProfileWakeup(profile.id, { pool, trigger: 'manual' });
    },
  },
  {
    method: 'POST',
    path: '/_agy/wakeup/config',
    auth: true,
    handler: async (req) => {
      const body = await readJsonBody(req);
      return agyService.updateWakeupConfig({ enabled: body?.enabled, pools: body?.pools });
    },
  },
  {
    method: 'POST',
    path: '/_agy/settings',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.updateProfileSettings(resolveTargetProfile(url, body), {
        model: body?.model,
        useG1Credits: body?.useG1Credits,
      });
    },
  },
  {
    method: 'POST',
    path: '/_agy/conversations/compact',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req, 16 * 1024);
      const profile = resolveTargetProfile(url, body);
      return runConversationsCompact(profile, { dryRun: Boolean(body?.dryRun), ids: body?.ids });
    },
  },
  {
    method: 'GET',
    path: '/_agy/auth/status',
    auth: true,
    handler: async (req, url) => {
      const profile = resolveTargetProfile(url);
      return getLoginStatus(profile.id, agyService.getKnownEmail(profile.id));
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/start',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return startLoginSession(resolveTargetProfile(url, body));
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/submit',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      const profile = resolveTargetProfile(url, body);
      const result = await submitLoginCode(
        profile.id,
        body?.sessionId,
        body?.code,
        (newEmail) => agyService.handlePostLoginRefresh(profile, newEmail)
      );
      return {
        ...result,
        profiles: agyService.buildAllProfilesPayload(),
      };
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/cancel',
    auth: true,
    handler: async () => {
      cleanupLoginSession();
      return { ok: true };
    },
  },
  {
    method: 'POST',
    path: '/_agy/profiles',
    auth: true,
    handler: async (req) => {
      const body = await readJsonBody(req);
      return agyService.createProfile(body?.label);
    },
  },
  {
    method: 'PATCH',
    path: '/_agy/profiles',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.renameProfile(extractProfileId(url, body), body?.label);
    },
  },
  {
    method: 'DELETE',
    path: '/_agy/profiles',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.deleteProfile(extractProfileId(url, body));
    },
  },
  {
    method: 'POST',
    path: '/_agy/profiles/promote',
    auth: true,
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.promoteProfileToPrimary(extractProfileId(url, body));
    },
  },
];

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    url = new URL('/', 'http://localhost');
  }
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // Public health endpoint (strictly zero PII — no emails or user labels).
  if (pathname === '/_agy/health' && (method === 'GET' || method === 'HEAD')) {
    const summary = agyService.buildHealthSummary();
    const body = JSON.stringify({
      ok: true,
      upstream: `${config.upstreamHost}:${config.upstreamPort}`,
      profileCount: summary.profileCount,
      authenticatedCount: summary.authenticatedCount,
      status: summary.status,
      stale: summary.stale,
      hasData: summary.hasData,
      availableModelCount: summary.availableModelCount,
      historyCount: historyStore.count(),
      fetchedAt: summary.fetchedAt,
      activeModel: summary.activeModel,
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body, 'utf8'),
      'Cache-Control': 'no-store',
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  const asset = STATIC_ASSETS.get(pathname);
  if (asset && (method === 'GET' || method === 'HEAD')) {
    try {
      const content = await readFile(asset.url);
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : content);
    } catch (err) {
      console.error('[beszel-agy-proxy] asset read error:', pathname, err?.code || err?.message);
      sendJson(res, 500, { error: 'Failed to read asset' });
    }
    return;
  }

  const route = API_ROUTES.find((r) => r.path === pathname && r.method === method);
  if (route) {
    try {
      const authorization = req.headers.authorization;
      if (route.auth === 'session' || route.auth === 'admin') {
        await requireBeszelSession(authorization, { admin: route.auth === 'admin' });
      } else if (route.auth !== false && !(await verifyPocketBaseToken(authorization))) {
        throw new HttpError(401, 'Unauthorized');
      }
      const payload = await route.handler(req, url);
      sendJson(res, 200, payload);
    } catch (err) {
      sendJson(res, err?.statusCode || 500, {
        ok: false,
        error: err?.message || 'Internal Server Error',
      });
    }
    return;
  }

  proxyHttp(req, res, pathname);
});

attachUpgradeProxy(server);

let stopCodexSampling;

function shutdown() {
  stopCodexSampling?.();
  agyService.shutdown();
  cleanupLoginSession();
  cleanupAllTempLogs(profileStore.list());
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

let isMainModule = false;
if (process.argv[1]) {
  try {
    isMainModule = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    isMainModule = false;
  }
}

if (isMainModule) {
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.listen(config.listenPort, config.listenHost, () => {
    console.log(
      `[beszel-agy-proxy] listening on http://${config.listenHost}:${config.listenPort} -> http://${config.upstreamHost}:${config.upstreamPort}`
    );
    stopCodexSampling = startCodexQuotaSampling();
    agyService.startPolling();
  });
}
