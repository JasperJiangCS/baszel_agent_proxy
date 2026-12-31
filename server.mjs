import http from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HttpError, config } from './lib/config.mjs';
import { buildStaticAssetManifest } from './lib/core/asset-version.mjs';
import { runConversationsCompact } from './lib/agy/agents.mjs';
import { cleanupAllTempLogs, killActiveAgyProcesses } from './lib/agy/agy-cli.mjs';
import { createHistoryStore } from './lib/agy/history.mjs';
import {
  cleanupLoginSession,
  getLoginStatus,
  isAnyLoginSubmitting,
  startLoginSession,
  submitLoginCode,
} from './lib/agy/oauth.mjs';
import { createProfileStore } from './lib/agy/profiles.mjs';
import { createAgyService } from './lib/agy/service.mjs';
import { createWakeupStore } from './lib/agy/wakeup-helpers.mjs';
import { createGeminiClient } from './lib/gemini/client.mjs';
import { geminiRoutes } from './lib/gemini/routes.mjs';
import { createGeminiService } from './lib/gemini/service.mjs';
import { createSub2ApiService } from './lib/sub2api/service.mjs';
import {
  attachUpgradeProxy,
  proxyHttp,
  readJsonBody,
  requireBeszelSession,
  sendJson,
} from './lib/proxy.mjs';

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));
const assetManifest = buildStaticAssetManifest(PUBLIC_DIR);
const VERSION_HEADERS = Object.freeze({ 'X-Agy-Version': assetManifest.version });

const profileStore = createProfileStore();
const historyStore = createHistoryStore(config.historyFile);
const wakeupStore = createWakeupStore(config.wakeupStateFile);
const agyService = createAgyService({ profileStore, historyStore, wakeupStore });

function sub2apiAdminUrl() {
  try {
    const url = new URL(process.env.SUB2API_ADMIN_URL);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    // Omit link until a reachable HTTPS address is configured.
  }
  return null;
}

const sub2apiService = createSub2ApiService({
  isEmailManagedExternally: (email) => agyService.hasAuthenticatedEmail(email),
  adminUrl: sub2apiAdminUrl,
});

const geminiService = process.env.GEMINI_APP2API_URL ? createGeminiService({
  client: createGeminiClient({ baseUrl: process.env.GEMINI_APP2API_URL }),
  adminUrl: process.env.GEMINI_APP2API_ADMIN_URL,
}) : null;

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

function buildSub2ApiRoutes(prefix) {
  return [
    ...['usage', 'refresh'].map((action) => ({
      method: action === 'refresh' ? 'POST' : 'GET',
      path: `${prefix}/${action}`,
      auth: 'session',
      handler: async (req, url, sessionUser) =>
        sub2apiService.getUsage({
          accountId: url.searchParams.get('account'),
          detail: url.searchParams.get('detail') === '1',
          force: action === 'refresh',
          isAdmin: sessionUser?.role === 'admin',
        }),
    })),
    {
      method: 'POST',
      path: `${prefix}/scheduling`,
      auth: 'admin',
      handler: async (req) => sub2apiService.setScheduling(await readJsonBody(req)),
    },
    {
      method: 'POST',
      path: `${prefix}/recovery`,
      auth: 'admin',
      handler: async (req) => sub2apiService.recoverAccount(await readJsonBody(req)),
    },
    {
      method: 'POST',
      path: `${prefix}/reset`,
      auth: 'admin',
      handler: async (req) => sub2apiService.resetQuota(await readJsonBody(req)),
    },
    {
      method: 'POST',
      path: `${prefix}/reset-ack`,
      auth: 'admin',
      handler: async (req) => sub2apiService.acknowledgeReset(await readJsonBody(req)),
    },
    {
      method: 'POST',
      path: `${prefix}/wakeup`,
      auth: 'admin',
      handler: async (req) => {
        const body = await readJsonBody(req);
        return sub2apiService.wakeupAccount({
          accountId: body?.accountId,
          poolKey: typeof body?.poolKey === 'string' && body.poolKey.trim() ? body.poolKey.trim() : null,
          trigger: 'manual',
        });
      },
    },
    {
      method: 'POST',
      path: `${prefix}/wakeup/config`,
      auth: 'admin',
      handler: async (req) => {
        const body = await readJsonBody(req);
        return sub2apiService.updateWakeupConfig({ enabled: body?.enabled });
      },
    },
  ];
}

// Local AGY credential/profile/settings/details routes require admin role to protect host OAuth tokens & PII.
const API_ROUTES = [
  ...geminiRoutes(geminiService),
  { method: 'GET', path: '/_agy/sub2api/version', auth: 'admin', handler: sub2apiService.getVersion },
  ...buildSub2ApiRoutes('/_agy/sub2api'),
  ...buildSub2ApiRoutes('/_agy/codex'),
  {
    method: 'GET',
    path: '/_agy/usage',
    auth: 'admin',
    handler: async (req, url) => agyService.getProfileUsagePayload(resolveTargetProfile(url)),
  },
  {
    method: 'POST',
    path: '/_agy/refresh',
    auth: 'admin',
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.refreshProfileUsage(resolveTargetProfile(url, body));
    },
  },
  {
    method: 'GET',
    path: '/_agy/details',
    auth: 'admin',
    handler: async (req, url) =>
      agyService.getProfileDetails(resolveTargetProfile(url), {
        fresh: url.searchParams.get('fresh') === '1',
      }),
  },
  {
    method: 'POST',
    path: '/_agy/wakeup',
    auth: 'admin',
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
    auth: 'admin',
    handler: async (req) => {
      const body = await readJsonBody(req);
      return agyService.updateWakeupConfig({ enabled: body?.enabled, pools: body?.pools });
    },
  },
  {
    method: 'POST',
    path: '/_agy/settings',
    auth: 'admin',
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
    auth: 'admin',
    handler: async (req, url) => {
      const body = await readJsonBody(req, 16 * 1024);
      const profile = resolveTargetProfile(url, body);
      return runConversationsCompact(profile, { dryRun: Boolean(body?.dryRun), ids: body?.ids });
    },
  },
  {
    method: 'GET',
    path: '/_agy/auth/status',
    auth: 'admin',
    handler: async (req, url) => {
      const profile = resolveTargetProfile(url);
      return getLoginStatus(profile.id, agyService.getKnownEmail(profile.id));
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/start',
    auth: 'admin',
    handler: async (req, url) => {
      agyService.assertNotPromoting();
      const body = await readJsonBody(req);
      return startLoginSession(resolveTargetProfile(url, body));
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/submit',
    auth: 'admin',
    handler: async (req, url) => {
      agyService.assertNotPromoting();
      const body = await readJsonBody(req);
      const profile = resolveTargetProfile(url, body);
      const result = await submitLoginCode(profile.id, body?.sessionId, body?.code, (newEmail) =>
        agyService.handlePostLoginRefresh(profile, newEmail)
      );
      return { ...result, profiles: agyService.buildAllProfilesPayload() };
    },
  },
  {
    method: 'POST',
    path: '/_agy/auth/cancel',
    auth: 'admin',
    handler: async () => {
      if (isAnyLoginSubmitting()) throw new HttpError(409, '正在验证授权码，请稍候');
      cleanupLoginSession();
      return { ok: true };
    },
  },
  {
    method: 'POST',
    path: '/_agy/profiles',
    auth: 'admin',
    handler: async (req) => {
      const body = await readJsonBody(req);
      return agyService.createProfile(body?.label);
    },
  },
  {
    method: 'PATCH',
    path: '/_agy/profiles',
    auth: 'admin',
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return agyService.renameProfile(extractProfileId(url, body), body?.label);
    },
  },
  {
    method: 'DELETE',
    path: '/_agy/profiles',
    auth: 'admin',
    handler: async (req, url) => {
      const body = await readJsonBody(req);
      return await agyService.deleteProfile(extractProfileId(url, body));
    },
  },
  {
    method: 'POST',
    path: '/_agy/profiles/promote',
    auth: 'admin',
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
      assetVersion: assetManifest.version,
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
      ...VERSION_HEADERS,
    });
    res.end(method === 'HEAD' ? undefined : body);
    return;
  }

  const asset = assetManifest.assets.get(pathname);
  if (asset && (method === 'GET' || method === 'HEAD')) {
    try {
      const content = await readFile(asset.filePath);
      res.writeHead(200, {
        'Content-Type': asset.type,
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
        ...VERSION_HEADERS,
      });
      res.end(method === 'HEAD' ? undefined : content);
    } catch (err) {
      console.error('[beszel-agy-proxy] asset read error:', pathname, err?.code || err?.message);
      sendJson(res, 500, { error: 'Failed to read asset' }, VERSION_HEADERS);
    }
    return;
  }

  const route = API_ROUTES.find((r) => r.path === pathname && r.method === method);
  if (route) {
    try {
      const sessionUser = await requireBeszelSession(req.headers.authorization, {
        admin: route.auth === 'admin',
      });
      const payload = await route.handler(req, url, sessionUser);
      sendJson(res, 200, payload, VERSION_HEADERS);
    } catch (err) {
      const isHttp = err instanceof HttpError;
      const statusCode = isHttp ? err.statusCode : 500;
      const message = isHttp ? err.message : 'Internal Server Error';
      if (!isHttp) {
        console.error('[beszel-agy-proxy] unexpected API error:', method, pathname, err);
      }
      const headers =
        statusCode === 413 ? { ...VERSION_HEADERS, Connection: 'close' } : VERSION_HEADERS;
      if (statusCode === 413) {
        res.on('finish', () => req.destroy());
      }
      sendJson(res, statusCode, { ok: false, error: message }, headers);
    }
    return;
  }

  if (pathname.startsWith('/_agy/')) {
    sendJson(res, 404, { ok: false, error: 'Not Found' }, VERSION_HEADERS);
    return;
  }

  proxyHttp(req, res, pathname, { assetVersion: assetManifest.version });
});

server.requestTimeout = 180_000;
server.headersTimeout = 15_000;

const upgradeProxy = attachUpgradeProxy(server);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  const geminiClosed = geminiService?.dispose();
  sub2apiService.dispose();
  agyService.dispose();
  cleanupLoginSession(null, { force: true });
  killActiveAgyProcesses();
  cleanupAllTempLogs();
  upgradeProxy.closeAll();
  server.close(async () => {
    await geminiClosed;
    process.exit(0);
  });
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 2_500).unref();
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

  // Clear any orphaned temp logs left behind by an unclean crash before starting.
  cleanupAllTempLogs();

  server.listen(config.listenPort, config.listenHost, () => {
    console.log(
      `[beszel-agy-proxy] listening on http://${config.listenHost}:${config.listenPort} -> http://${config.upstreamHost}:${config.upstreamPort} (assets ${assetManifest.version})`
    );
    sub2apiService.startSampling();
    agyService.startPolling();
  });
}
