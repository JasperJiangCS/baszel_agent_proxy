import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGeminiClient } from '../lib/gemini/client.mjs';
import { geminiRoutes } from '../lib/gemini/routes.mjs';
import { createGeminiService } from '../lib/gemini/service.mjs';
import { accountSnapshot, gatewaySnapshot } from '../lib/gemini/snapshot.mjs';
import { createGeminiController } from '../public/gemini/controller.js';
import { renderGeminiHtml } from '../public/gemini/view.js';

const baseUrl = 'http://127.0.0.1:18989';
const adminUrl = 'https://gemini.example.invalid/admin/';
const password = async () => 'fixture-secret';
const time = Date.now();
const model = 'gemini-neon';
const accountId = 'acc_primary';
function account(overrides = {}) {
  return {
    id: accountId, label: 'Test <img src=x>', enabled: true, status: 'ready',
    authenticationStatus: 'signed_in', routingEligible: true,
    modelStates: { [model]: { state: 'verified', checkedAt: time } },
    routingEligibilityByModel: { [model]: true }, modelTelemetry: { [model]: { requests: 10 } },
    lastError: { code: 'TEST_FAILED', nativeEvidence: { upstreamMessage: 'SECRET' } },
    quota: { source: 'official', provider: 'google-robin', status: 'ok', updatedAt: time,
      usageRows: [
        { label: 'Weekly limit', percentMeaning: 'used', providerPercent: 2.751, helpItems: ['SECRET'] },
        { label: 'Current usage', percentMeaning: 'used', providerPercent: 0,
          timestampMeaning: 'window_refresh', providerTimestamp: time - 1000 },
        { label: 'Other', providerPercent: 55, providerTimestamp: time + 10000 },
      ] }, ...overrides,
  };
}

function service(t, request, opts = {}) {
  const s = createGeminiService({ client: { request, dispose() {} }, adminUrl, wait: async () => {}, ...opts });
  t.after(() => s.dispose());
  return s;
}

test('Gemini: bound credentials to loopback, share login, renew once on explicit rejection, CSRF and logout', async t => {
  let logins = 0;
  let logouts = 0;
  const fetchImpl = async (url, opts) => {
    const path = url.split('/').pop();
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Origin, baseUrl);
    if (path === 'login') {
      logins++;
      assert.deepEqual(JSON.parse(opts.body), { password: 'fixture-secret' });
      return Response.json({ csrf: `csrf-${logins}` }, { headers: { 'Set-Cookie': `gateway_admin=c${logins}; HttpOnly; Path=/admin` } });
    }
    if (opts.headers.Cookie === 'gateway_admin=c1') {
      return Response.json({ error: { code: 'ADMIN_LOGIN_REQUIRED' } }, { status: 401 });
    }
    assert.equal(opts.headers.Cookie, 'gateway_admin=c2');
    if (opts.method === 'POST') assert.equal(opts.headers['X-CSRF-Token'], 'csrf-2');
    if (path === 'logout') logouts++;
    return Response.json({ ok: true });
  };
  const c = createGeminiClient({ baseUrl, fetchImpl, password });
  t.after(() => c.dispose());
  await Promise.all([c.request('accounts'), c.request('overview')]);
  await c.request('accounts/acc_primary/quota', {});
  assert.equal(logins, 2);
  await c.dispose();
  assert.equal(logouts, 1);
  const unsafe = createGeminiClient({ baseUrl: 'http://127.0.0.1:80@host', fetchImpl, password });
  t.after(() => unsafe.dispose());
  await assert.rejects(unsafe.request('accounts'), { statusCode: 503 });
  assert.equal(logins, 2);
});

test('Gemini: explicit HTTPS tailnet origin supports gzip; never send secrets to unrelated URLs', async t => {
  const base = 'https://node.tailnet.ts.net:11443';
  let calls = 0;
  const fetchImpl = async (url, opts) => {
    calls++;
    assert.equal(opts.headers.Origin, base);
    assert.equal(opts.headers['Accept-Encoding'], 'gzip');
    assert.equal(opts.redirect, 'error');
    if (url.endsWith('login')) return Response.json({ csrf: 'csrf' }, { headers: { 'Set-Cookie': 'gateway_admin=session' } });
    return Response.json({});
  };
  for (const origin of [base + '.invalid', 'https://other.invalid', 'http://node.tailnet.ts.net',
      'https://node.tailnet.ts.net.invalid', base + '/path', base + '?secret', 'https://x:y@node.tailnet.ts.net']) {
    const invalid = createGeminiClient({ baseUrl: origin, fetchImpl, password });
    t.after(() => invalid.dispose());
    await assert.rejects(invalid.request('accounts'), { statusCode: 503 });
  }
  assert.equal(calls, 0);
  const c = createGeminiClient({ baseUrl: base, fetchImpl, password });
  t.after(() => c.dispose());
  await c.request('overview');
  assert.equal(calls, 2);
});

test('Gemini: reject oversized responses, sanitize errors, do not retry ambiguous POST failures', async t => {
  let writes = 0;
  const c = createGeminiClient({ baseUrl, password, fetchImpl: async url => {
    if (url.endsWith('/login')) return Response.json({ csrf: 'abc' }, { headers: { 'Set-Cookie': 'gateway_admin=v' } });
    if (url.endsWith('/overview')) return new Response('a'.repeat(2 * 1024 * 1024 + 1));
    if (url.endsWith('/test')) writes++;
    return Response.json({ error: { code: 'SECRET', message: 'SECRET' } }, { status: 500 });
  } });
  t.after(() => c.dispose());
  await assert.rejects(c.request('overview'), /过大/);
  await assert.rejects(c.request('accounts/acc_primary/test', { model }), e => e.statusCode === 502 && !/SECRET/.test(e.message));
  assert.equal(writes, 1);
});

test('Gemini: official used windows only, zero and unknown values, cooldown, escape HTML and strip diagnostics', () => {
  const data = accountSnapshot({ accounts: [account(), account({ id: 'acc_b', cooldownUntil: time + 10000 })] }, time);
  const a = data.accounts[0];
  assert.equal(data.ready, 1);
  assert.equal(data.accounts[1].status, 'cooldown');
  assert.equal(data.accounts[1].models[0].canTest, false);
  assert.deepEqual(a.rows.map(r => r.kind), ['current', 'weekly', 'other']);
  assert.equal(a.rows[2].used, false);
  assert.equal(a.rows[2].refreshAt, null);
  assert.doesNotMatch(JSON.stringify(data), /SECRET|nativeEvidence|helpItems/);
  const html = renderGeminiHtml({ data: { ...data, adminUrl }, accountId }, true);
  assert.match(html, /aria-label="当前窗口已用"[^>]+aria-valuetext="已用 0%"/);
  assert.match(html, /aria-label="每周额度已用"[^>]+aria-valuetext="已用 2\.75%"/);
  assert.match(html, /窗口已过/);
  assert.match(html, /原始比例/);
  assert.equal(html.match(/target="_blank"/g)?.length, 1);
  assert.ok(html.includes(`href="${adminUrl}"`));
  assert.doesNotMatch(html, /#accounts|#requests|#sessions|#prefix-cache|#playground/);
  assert.doesNotMatch(html, /<img|SECRET/);
  const raw = account();
  raw.quota.source = 'unknown';
  raw.quota.usageRows[1].providerPercent = null;
  const row = accountSnapshot({ accounts: [raw] }, time).accounts[0].rows[0];
  assert.deepEqual([row.used, row.refreshAt, row.percent], [false, null, null]);
  assert.throws(() => accountSnapshot({ accounts: [account({ id: '../x' })] }, time), /标识/);
  const g = gatewaySnapshot({ metrics: { requests: 30 }, audit: ['SECRET'], requests: Array.from({ length: 30 }, (_, i) =>
    ({ at: time + i, status: 200, sessionId: 'SECRET', request: 'SECRET' })) }, time);
  assert.equal(g.recent.length, 24);
  assert.equal(g.recent[0].at, time + 29);
  assert.doesNotMatch(JSON.stringify(g), /SECRET|audit|sessionId/);
});

test('Gemini: coalesce quota jobs, throttle automatic checks, keep stale snapshots and isolate optional stats', async t => {
  let now = time + 360_000;
  const paths = [];
  let offline = false;
  const s = service(t, async (path, body) => {
    paths.push(path);
    if (offline || path === 'overview') throw new Error('SECRET');
    if (path === 'accounts') return { accounts: [account()] };
    if (path === 'accounts/quota-refresh') {
      assert.deepEqual(body, { trigger: 'auto' });
      return { job: { id: 'job_1', status: 'running' } };
    }
    return { job: { id: 'job_1', status: 'completed', updated: 1, results: ['SECRET'] } };
  }, { now: () => now });
  const [a, b] = await Promise.all([s.usage(), s.usage()]);
  assert.equal(a.autoRefreshDue, true);
  assert.deepEqual(a, b);
  assert.deepEqual(paths, ['accounts']);
  const [first, second] = await Promise.all([s.refresh({ trigger: 'auto' }), s.refresh({ trigger: 'auto' })]);
  assert.deepEqual(first, second);
  assert.equal(first.job.updated, 1);
  assert.doesNotMatch(JSON.stringify(first), /SECRET/);
  assert.equal((await s.refresh({ trigger: 'auto' })).autoRefreshDue, false);
  await assert.rejects(s.refresh({ trigger: 'manual' }), { statusCode: 429 });
  assert.deepEqual(paths, ['accounts', 'accounts/quota-refresh', 'accounts/quota-refresh/job_1', 'accounts']);
  await assert.rejects(s.stats(), /网关统计/);
  assert.equal((await s.usage()).error, null);
  offline = true;
  now += 61_000;
  const stale = await s.usage();
  assert.match(stale.error, /账号/);
  assert.equal(stale.accounts.length, 1);
  assert.equal(stale.autoRefreshDue, false);
});

test('Gemini: single-account refresh targets known accounts only, model test requires confirmation, discards reply', async t => {
  const writes = [];
  const s = service(t, async (path, body) => {
    if (path === 'accounts') return { accounts: [account()] };
    writes.push([path, body]);
    return { model, choices: [{ message: { content: 'SECRET' } }] };
  }, { adminUrl: 'https://unsafe:secret@example.invalid' });
  assert.equal((await s.usage()).adminUrl, null);
  await assert.rejects(s.refresh({ accountId: '../x' }), { statusCode: 404 });
  await assert.rejects(s.refresh({}), { statusCode: 400 });
  await s.refresh({ accountId });
  await assert.rejects(s.refresh({ accountId }), { statusCode: 429 });
  await assert.rejects(s.testModel({ accountId, model }), { statusCode: 400 });
  await assert.rejects(s.testModel({ accountId, model: 'unknown', confirmed: true }), { statusCode: 409 });
  const body = { accountId, model, confirmed: true };
  const checking = s.testModel(body);
  await assert.rejects(s.testModel(body), { statusCode: 409 });
  assert.doesNotMatch(JSON.stringify(await checking), /SECRET|choices/);
  await assert.rejects(s.testModel(body), { statusCode: 429 });
  assert.deepEqual(writes, [['accounts/acc_primary/quota', {}], ['accounts/acc_primary/test', { model }]]);
  assert.ok(geminiRoutes(s).every(r => r.auth === 'admin'));
  assert.deepEqual(await geminiRoutes(null)[0].handler(), { disabled: true });
});

test('Gemini: no hidden polling, local account switches cancel confirmation, auth changes discard delayed reads', async () => {
  let visible = false;
  let detail = false;
  const paths = [];
  const accounts = [account(), account({ id: 'acc_second' })];
  const reply = Promise.withResolvers();
  const ctrl = createGeminiController({ render() {}, isDetail: () => detail, isVisible: () => visible,
    request: async path => {
      paths.push(path);
      if (path.endsWith('gateway')) return reply.promise;
      if (path.endsWith('version')) return { version: '1.22.0' };
      return accountSnapshot({ accounts }, time);
    } });
  ctrl.syncToken('one');
  await ctrl.fetchUsage();
  assert.equal(paths.length, 0);
  visible = true;
  await ctrl.fetchUsage();
  detail = true;
  await ctrl.fetchUsage();
  ctrl.handleAction('gemini-try', model);
  ctrl.handleAction('gemini-select', 'acc_second');
  ctrl.handleAction('gemini-test', model);
  assert.equal(ctrl.getSession().confirm, null);
  assert.deepEqual(paths, ['/_agy/gemini/usage', '/_agy/gemini/version', '/_agy/gemini/gateway']);
  const old = ctrl.getSession();
  ctrl.syncToken('two');
  assert.ok(old.lifetime.signal.aborted);
  reply.resolve({ recent: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctrl.getSession().stats, null);
  assert.equal(ctrl.getSession().data, null);
  ctrl.syncToken(null);
});

test('Gemini: gateway version is the running release only, not arbitrary overview text', () => {
  const stats = version => gatewaySnapshot({ metrics: {}, requests: [], version, latestVersion: '9.9.9' }, time);
  assert.equal(stats('v1.22.0').version, '1.22.0');
  assert.equal(stats('1.23.0-rc.2').version, '1.23.0-rc.2');
  for (const value of [null, {}, 'dev', '1.2.3<img>', '1.2.3-' + 'x'.repeat(64)]) {
    assert.equal(stats(value).version, null);
  }
});

test('Gemini: overview version projects only the release and shares its cache with detail', async t => {
  let clock = time;
  const paths = [];
  const s = service(t, async path => {
    paths.push(path);
    if (path === 'overview') return { version: '1.23.0', metrics: {}, requests: [] };
    if (clock > time + 300_000) throw new Error('offline');
    return { version: 'v1.22.0', settings: { private: 'SECRET' }, recentErrors: ['SECRET'] };
  }, { now: () => clock });
  const route = geminiRoutes(s).find(r => r.path === '/_agy/gemini/version');
  assert.equal(route.auth, 'admin');
  assert.equal(route.method, 'GET');
  const v = { version: '1.22.0' };
  assert.deepEqual(await Promise.all([route.handler(), route.handler()]), [v, v]);
  assert.deepEqual(paths, ['diagnostics']);
  clock += 90_000;
  assert.equal((await s.stats()).version, '1.23.0');
  assert.deepEqual(await route.handler(), { version: '1.23.0' });
  assert.deepEqual(paths, ['diagnostics', 'overview']);
  clock += 301_000;
  assert.deepEqual(await route.handler(), { version: null });
});

test('Gemini: overview loads the version independently and cannot overwrite a newer detail release', async () => {
  const pending = Promise.withResolvers();
  const calls = [];
  let detail = false;
  const ctrl = createGeminiController({ render() {}, isVisible: () => true, isDetail: () => detail,
    request: async path => {
      calls.push(path);
      if (path.endsWith('/version')) return pending.promise;
      if (path.endsWith('/gateway')) return { recent: [], version: '1.23.0' };
      return accountSnapshot({ accounts: [account()] }, time);
    } });
  ctrl.syncToken('fixture');
  await ctrl.fetchUsage();
  await ctrl.fetchUsage();
  assert.equal(ctrl.getSession().accountId, accountId);
  assert.deepEqual(calls, ['/_agy/gemini/usage', '/_agy/gemini/version']);
  detail = true;
  await ctrl.fetchUsage();
  pending.resolve({ version: '1.22.0' });
  await new Promise(resolve => setImmediate(resolve));
  detail = false;
  await ctrl.fetchUsage();
  assert.match(renderGeminiHtml(ctrl.getSession()), />v1\.23\.0<\/small>/);
  assert.equal(calls.length, 3);
  ctrl.syncToken(null);
});

test('Gemini: cold overview shows the release before detail and skips extra calls on account changes', async () => {
  const calls = [];
  const ctrl = createGeminiController({ render() {}, isVisible: () => true, isDetail: () => false,
    request: async path => {
      calls.push(path);
      if (path.endsWith('/version')) return { version: '1.22.0' };
      return accountSnapshot({ accounts: [account(), account({ id: 'acc_second' })] }, time);
    } });
  ctrl.syncToken('one');
  await ctrl.fetchUsage();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(renderGeminiHtml(ctrl.getSession()), />v1\.22\.0<\/small>/);
  ctrl.handleAction('gemini-select', 'acc_second');
  await ctrl.fetchUsage();
  assert.match(renderGeminiHtml(ctrl.getSession()), />v1\.22\.0<\/small>/);
  assert.deepEqual(calls, ['/_agy/gemini/usage', '/_agy/gemini/version']);
  ctrl.syncToken(null);
});
