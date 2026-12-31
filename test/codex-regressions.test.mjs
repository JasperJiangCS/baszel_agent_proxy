import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { buildStaticAssetManifest } from '../lib/core/asset-version.mjs';
import {
  computeEffectiveAccountStatus,
  computeTimerState,
} from '../lib/core/quota-state.mjs';
import { WakeupScheduler } from '../lib/core/wakeup-scheduler.mjs';
import { createAccountWakeupStore } from '../lib/core/wakeup-store.mjs';
import { selectLightestAntigravityModel } from '../lib/sub2api/adapters/antigravity.mjs';
import { selectLightestCodexModel } from '../lib/sub2api/adapters/openai.mjs';
import { CacheCell } from '../lib/sub2api/cache-pool.mjs';
import { Sub2ApiClient } from '../lib/sub2api/client.mjs';
import { createQuotaHistoryStore } from '../lib/sub2api/quota-history.mjs';
import { QuotaResetStore } from '../lib/sub2api/reset-store.mjs';
import { createSub2ApiService } from '../lib/sub2api/service.mjs';
import {
  filterAccountsByGroup,
  resolveSub2ApiSelection,
  sub2apiUsagePath,
} from '../public/sub2api/store.js';
import { renderSub2ApiHtml } from '../public/sub2api/view.js';
import { formatResetTime } from '../public/api.js';

const scratch = await mkdtemp(join(tmpdir(), 'beszel-sub2api-test-'));
after(() => rm(scratch, { recursive: true, force: true }));

function makeTestService({
  fetchImpl,
  now = () => Date.now(),
  historyFile = join(scratch, `hist-${Math.random().toString(16).slice(2)}.jsonl`),
  resetFile = join(scratch, `reset-${Math.random().toString(16).slice(2)}.json`),
  wakeupFile = join(scratch, `wake-${Math.random().toString(16).slice(2)}.json`),
  isEmailManagedExternally = () => false,
  adminUrl = 'https://sub2api.example.invalid/admin/accounts',
} = {}) {
  const client = new Sub2ApiClient({
    baseUrl: 'http://sub2api.local/api/v1',
    readKey: async () => 'fixture-key',
    fetchImpl,
  });
  const historyStore = createQuotaHistoryStore(historyFile, { now });
  const resetStore = new QuotaResetStore(resetFile);
  const wakeupStore = createAccountWakeupStore(wakeupFile, { now });
  const service = createSub2ApiService({
    client,
    historyStore,
    resetStore,
    wakeupStore,
    now,
    isEmailManagedExternally,
    adminUrl,
  });
  return { service, historyStore, resetStore, wakeupStore, historyFile, resetFile, wakeupFile };
}

function detailHtml(data, { admin = false, accountId = '1', extra = {} } = {}) {
  const accounts = data.accounts || [
    { id: accountId, name: 'Test account', platform: data.activePlatform || 'openai', platformDisplayName: 'OpenAI' },
  ];
  return renderSub2ApiHtml({ accountId, accounts, groups: data.groups || [], groupKey: 'all', data, admin, ...extra }, { detail: true });
}

test('sub2apiUsagePath handles query params without URLSearchParams.size and filterAccountsByGroup works dynamically', (t) => {
  t.mock.getter(URLSearchParams.prototype, 'size', () => undefined);
  assert.equal(sub2apiUsagePath({}), '/_agy/sub2api/usage');
  assert.equal(sub2apiUsagePath({ accountId: '2', detail: true }), '/_agy/sub2api/usage?account=2&detail=1');
  assert.equal(sub2apiUsagePath({ accountId: '7', detail: true, force: true }), '/_agy/sub2api/refresh?account=7&detail=1');

  const accounts = [
    { id: '1', platform: 'openai', groups: [{ key: 'group:2', name: 'OpenAI' }] },
    { id: '7', platform: 'antigravity', groups: [{ key: 'group:3', name: 'Antigravity' }] },
    { id: '9', platform: 'future', groups: [{ key: 'group:9', name: 'FutureGroup' }] },
  ];
  assert.equal(filterAccountsByGroup(accounts, 'all').length, 3);
  assert.deepEqual(filterAccountsByGroup(accounts, 'group:3').map((a) => a.id), ['7']);
  assert.deepEqual(filterAccountsByGroup(accounts, 'group:9').map((a) => a.id), ['9']);
});

test('SSOT computeTimerState covers pending, wakeup anchor, locked samples, active, expired, and frontend formatting', () => {
  const t0 = Date.parse('2026-12-25T10:00:00Z');
  const fiveH = 5 * 3600_000;
  const sevenD = 7 * 86400_000;

  // 100% full sliding timestamp with no anchor -> pending.
  assert.equal(
    computeTimerState({
      usedPercent: 0,
      resetAt: new Date(t0 + fiveH - 3_000).toISOString(),
      windowId: '5h',
      fetchedAt: new Date(t0).toISOString(),
      now: t0,
    }),
    'pending'
  );
  // 100% full right after a successful wakeup -> active (eliminates 2m blind zone).
  const wakeupOk = { lastStatus: 'ok', lastAt: new Date(t0 - 2_000).toISOString() };
  assert.equal(
    computeTimerState({
      usedPercent: 0,
      resetAt: new Date(t0 + fiveH - 3_000).toISOString(),
      windowId: '5h',
      fetchedAt: new Date(t0).toISOString(),
      now: t0,
      wakeup: wakeupOk,
    }),
    'active'
  );
  // 100% full with a locked resetAt across two samples >= 60s apart -> active (even without wakeup).
  const lockedReset = new Date(t0 + fiveH - 60_000).toISOString();
  assert.equal(
    computeTimerState({
      usedPercent: 0,
      resetAt: lockedReset,
      windowId: '5h',
      fetchedAt: new Date(t0).toISOString(),
      now: t0,
      samples: [{ t: t0 - 90_000, usedPercent: 0, resetAt: lockedReset }],
    }),
    'active'
  );
  // 100% full whose resetAt slipped forward across samples -> pending.
  assert.equal(
    computeTimerState({
      usedPercent: 0,
      resetAt: new Date(t0 + fiveH - 10_000).toISOString(),
      windowId: '5h',
      fetchedAt: new Date(t0).toISOString(),
      now: t0,
      samples: [{ t: t0 - 90_000, usedPercent: 0, resetAt: new Date(t0 - 90_000 + fiveH - 10_000).toISOString() }],
    }),
    'pending'
  );
  // Later weekly reset moving resetAt past wakeMs + fullWindow + 10s -> pending again.
  assert.equal(
    computeTimerState({
      usedPercent: 0,
      resetAt: new Date(t0 + 4 * 60_000 + sevenD).toISOString(),
      windowId: '7d',
      fetchedAt: new Date(t0 + 4 * 60_000).toISOString(),
      now: t0 + 4 * 60_000,
      wakeup: wakeupOk,
    }),
    'pending'
  );
  // Consumed & expired windows.
  assert.equal(
    computeTimerState({
      usedPercent: 12,
      resetAt: new Date(t0 - 1_000).toISOString(),
      windowId: '5h',
      fetchedAt: new Date(t0 - 60_000).toISOString(),
      now: t0,
    }),
    'expired'
  );
  assert.equal(formatResetTime(null, 100, { timerState: 'pending' }), '满额待用 · 尚未开始计时');
  assert.equal(formatResetTime(new Date(t0 - 1_000).toISOString(), 80, { timerState: 'expired' }), '已到重置时间 · 等待同步');
});

test('SSOT computeEffectiveAccountStatus reconciles stale rateLimitUntil against fresh quota', () => {
  const now = Date.parse('2026-12-25T10:00:00Z');
  const account = {
    status: 'active',
    schedulable: true,
    rateLimitUntil: new Date(now + 2 * 86400_000).toISOString(),
  };
  const freshOpenQuota = {
    fetchedAt: new Date(now - 60_000).toISOString(),
    rateLimitAllowed: true,
    windows: [{ id: '5h', usedPercent: 0 }, { id: '7d', usedPercent: 5 }],
  };
  const reconciled = computeEffectiveAccountStatus(account, freshOpenQuota, now);
  assert.equal(reconciled.code, 'available');
  assert.equal(reconciled.text, '可调度');
  assert.equal(reconciled.staleRateLimit, true);
  assert.equal(reconciled.recovery, 'rate-limit');
  assert.equal(reconciled.healthyForWakeup, true);

  // Without live quota confirmation, rate limit stays active and blocks wakeup.
  const trulyLimited = computeEffectiveAccountStatus(account, null, now);
  assert.equal(trulyLimited.code, 'rate-limit');
  assert.equal(trulyLimited.healthyForWakeup, false);

  // Exhausted fresh quota keeps rate limit active.
  const exhausted = computeEffectiveAccountStatus(
    account,
    { ...freshOpenQuota, windows: [{ id: '5h', usedPercent: 100 }] },
    now
  );
  assert.equal(exhausted.code, 'rate-limit');
  assert.equal(exhausted.healthyForWakeup, false);

  // Overload exposes recovery and blocks wakeup.
  const overload = computeEffectiveAccountStatus(
    { status: 'active', schedulable: true, overloadUntil: new Date(now + 600_000).toISOString() },
    freshOpenQuota,
    now
  );
  assert.equal(overload.code, 'overload');
  assert.equal(overload.recovery, 'overload');
  assert.equal(overload.healthyForWakeup, false);
});

test('CacheCell generation invalidation drops stale in-flight responses and WakeupScheduler disposes cleanly', async () => {
  const cell = new CacheCell();
  let resolveOld;
  const oldFlight = cell.load(
    () => new Promise((resolve) => { resolveOld = resolve; }),
    { force: true }
  );
  cell.invalidate();
  resolveOld({ stale: true });
  await oldFlight;
  assert.equal(cell.data, null);

  let ran = 0;
  const scheduler = new WakeupScheduler({ jitterMinMs: 25, jitterMaxMs: 35 });
  scheduler.reconcile({
    enabled: true,
    candidates: [{ key: 'a', isEligible: () => true, run: () => { ran++; } }],
  });
  assert.equal(scheduler.pendingCount, 1);
  scheduler.dispose();
  assert.equal(scheduler.pendingCount, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(ran, 0);
});

test('buildStaticAssetManifest recursively discovers public/** assets and hashes deterministically', () => {
  const m1 = buildStaticAssetManifest(new URL('../public', import.meta.url).pathname);
  const m2 = buildStaticAssetManifest(new URL('../public', import.meta.url).pathname);
  assert.equal(m1.version, m2.version);
  assert.match(m1.version, /^[0-9a-f]{12}$/);
  assert.ok(m1.assets.has('/_agy/widget.js'));
  assert.ok(m1.assets.has('/_agy/sub2api/view.js'));
  assert.ok(m1.assets.has('/_agy/agy/controller.js'));
  assert.ok(m1.assets.has('/_agy/ui/shared.js'));
  assert.ok(m1.assets.has('/_agy/styles.css'));
});

test('forecast and curve share periods across timestamp jitter and real resets', async () => {
  const minute = 60_000;
  const now = Math.floor(Date.now() / (20 * minute)) * 20 * minute - 10 * minute;
  const resetAt = now + 30 * minute;
  const windows = (usedPercent, timestamp) => [{ id: '5h', usedPercent, resetAt: new Date(timestamp).toISOString() }];
  const row = (offset, usedPercent, timestamp) => ({ accountId: '1', t: now + offset * minute, windows: windows(usedPercent, timestamp) });
  const samples = [row(-45, 10, resetAt), row(-25, 20, resetAt + 1_000), row(-5, 30, resetAt - 1_000)];
  const historyFile = join(scratch, 'trend.jsonl');
  await writeFile(historyFile, samples.map((point) => JSON.stringify(point)).join('\n'));
  const history = createQuotaHistoryStore(historyFile);
  const pathSegments = (data) => {
    const path = detailHtml({ quotaHistory: data }).match(/class="agy-codex-quota-chart"[^]*?<path d="([^"]+)"/)[1];
    return path.match(/M/g).length;
  };
  const beforeReset = history.details('1', null, now);
  assert.equal(beforeReset.windows[0].burnPctPerHour, 30);
  assert.equal(pathSegments(beforeReset), 1);

  const quota = { fetchedAt: new Date(now).toISOString(), windows: windows(2, resetAt + 5 * 60 * minute) };
  const afterReset = history.details('1', quota, now);
  assert.equal(afterReset.windows[0].points.length, 4);
  assert.equal(afterReset.windows[0].burnPctPerHour, null);
  assert.equal(pathSegments(afterReset), 2);

  quota.windows = windows(2, resetAt);
  const afterEarlyReset = history.details('1', quota, now);
  assert.equal(afterEarlyReset.windows[0].burnPctPerHour, null);
  assert.equal(pathSegments(afterEarlyReset), 2);
});

test('a lost reset response blocks another submission across service restart until acknowledged', async () => {
  const resetFile = join(scratch, 'lost-reset.json');
  const historyFile = join(scratch, 'lost-reset-hist.jsonl');
  let now = Date.now();
  const credits = { '1': 3, '2': 2 };
  const submissions = [];
  const ok = (data) => Response.json({ code: 0, data });
  const accountList = Object.keys(credits).map((id) => ({ id: Number(id), platform: 'openai', type: 'oauth' }));
  let markPosted;
  const posted = new Promise((resolve) => { markPosted = resolve; });
  let dropResponse;
  const lostResponse = new Promise((_, reject) => { dropResponse = reject; });

  const fetchImpl = async (url, { method } = {}) => {
    const path = new URL(url).pathname;
    const id = path.match(/\/accounts\/(\d+)/)?.[1];
    if (path.endsWith('/accounts')) return ok({ items: accountList, pages: 1 });
    if (path.endsWith('/quota')) {
      return ok({
        fetched_at: Math.floor(now / 1000),
        rate_limit_reset_credits: { available_count: credits[id] },
      });
    }
    if (path.endsWith('/reset-quota') && method === 'POST') {
      submissions.push(id);
      if (id === '1') {
        markPosted();
        return lostResponse;
      }
      credits[id]--;
      return ok({ windows_reset: 2 });
    }
    if (path.endsWith('/models')) return ok([]);
    if (path.endsWith('/stats')) return ok({ summary: {}, history: [] });
    if (path.endsWith('/today-stats')) return ok({});
    throw new Error(`Unexpected fixture route ${path}`);
  };

  const firstRun = makeTestService({ fetchImpl, now: () => now, resetFile, historyFile });
  const body = { accountId: '1', expectedCredits: 3 };
  const first = firstRun.service.resetQuota(body);
  await posted;
  try {
    const busy = await firstRun.service.getUsage({ accountId: '1', detail: true });
    assert.equal(busy.resetPending, true);
    assert.equal(busy.resetPendingReason, 'in-flight');
    await assert.rejects(firstRun.service.resetQuota(body), { statusCode: 409 });
  } finally {
    dropResponse(new Error('Connection closed before the response'));
    assert.deepEqual(await first, { accountId: '1', outcome: 'pending' });
  }

  now += 61_000;
  const usage = await firstRun.service.getUsage({ accountId: '1', detail: true });
  assert.equal(usage.resetPending, true);
  assert.equal(usage.resetPendingReason, 'unknown');
  const html = detailHtml(usage, { admin: true });
  assert.match(html, /上次重置结果未知/);
  assert.match(html, /前往 Sub2API 核对/);
  assert.doesNotMatch(html, /data-action="sub2api-reset-(ask|confirm)"/);
  await assert.rejects(firstRun.service.resetQuota(body), { statusCode: 409 });

  // Fresh injected service instance simulates process restart cleanly (no ?restarted import hack).
  const restarted = makeTestService({ fetchImpl, now: () => now, resetFile, historyFile });
  now += 61_000;
  credits['1'] = 2;
  assert.equal((await restarted.service.getUsage({ accountId: '1', detail: true })).resetPendingReason, 'unknown');
  await assert.rejects(restarted.service.resetQuota({ ...body, expectedCredits: 2 }), { statusCode: 409 });
  assert.deepEqual(submissions, ['1']);

  const other = await restarted.service.resetQuota({ accountId: '2', expectedCredits: 2 });
  assert.equal(other.outcome, 'confirmed');
  assert.equal((await restarted.service.getUsage({ accountId: '2', detail: true })).resetPending, false);
  const saved = new Map(JSON.parse(await readFile(resetFile, 'utf8')));
  assert.equal(saved.get('1').confirmed, false);
  assert.equal(saved.has('2'), false);

  const lockedHtml = detailHtml(usage, { admin: true });
  assert.match(lockedHtml, /data-action="sub2api-reset-ack-ask"/);
  const ackConfirmHtml = detailHtml(usage, { admin: true, extra: { confirmResetAck: '1' } });
  assert.match(ackConfirmHtml, /data-action="sub2api-reset-ack-confirm"/);

  assert.deepEqual(await restarted.service.acknowledgeReset({ accountId: '1' }), { accountId: '1', cleared: true });
  assert.deepEqual(await restarted.service.acknowledgeReset({ accountId: '1' }), { accountId: '1', cleared: false });
  assert.equal((await restarted.service.getUsage({ accountId: '1', detail: true })).resetPending, false);
  const savedAfterAck = new Map(JSON.parse(await readFile(resetFile, 'utf8')));
  assert.equal(savedAfterAck.has('1'), false);
});

test('idle 100% sliding resetAt stays continuous and does not dilute active burn rate', async () => {
  const minute = 60_000;
  const now = Math.floor(Date.now() / (20 * minute)) * 20 * minute;
  const makeRow = (offsetMin, usedPercent, resetOffsetMin) => ({
    accountId: '1',
    t: now + offsetMin * minute,
    windows: [{ id: '5h', usedPercent, resetAt: new Date(now + resetOffsetMin * minute).toISOString() }],
  });
  const samples = [
    makeRow(-105, 0, 195),
    makeRow(-85, 0, 215),
    makeRow(-65, 0, 235),
    makeRow(-45, 0, 255),
    makeRow(-25, 0, 275),
    makeRow(-20, 5, 280),
    makeRow(-10, 10, 280),
    makeRow(-5, 15, 280),
  ];
  const historyFile = join(scratch, 'idle-sliding.jsonl');
  await writeFile(historyFile, samples.map((point) => JSON.stringify(point)).join('\n'));
  const history = createQuotaHistoryStore(historyFile);
  const data = history.details('1', null, now);
  assert.equal(data.windows[0].burnPctPerHour, 40);
  const html = detailHtml({
    activePlatform: 'openai',
    fetchedAt: new Date(now).toISOString(),
    windows: [{ id: '5h', usedPercent: 0, timerState: 'pending', resetAt: new Date(now + 300 * minute).toISOString() }],
    quotaHistory: data,
  });
  const path = html.match(/class="agy-codex-quota-chart"[^]*?<path d="([^"]+)"/)[1];
  assert.equal(path.match(/M/g).length, 1);
  assert.ok((path.match(/L/g) || []).length >= 2);
  assert.match(html, /满额待用 · 尚未开始计时/);
});

test('4xx rejection from reset-quota does not lock account and failed quota retries immediately', async () => {
  const resetFile = join(scratch, 'reject-reset.json');
  let now = Date.now();
  let quotaCalls = 0;
  let failQuota = true;
  const ok = (data) => Response.json({ code: 0, data });

  const { service } = makeTestService({
    resetFile,
    now: () => now,
    fetchImpl: async (url, { method } = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/accounts')) return ok({ items: [{ id: 1, platform: 'openai', type: 'oauth' }], pages: 1 });
      if (path.endsWith('/quota')) {
        quotaCalls++;
        if (failQuota) return new Response('upstream error', { status: 502 });
        return ok({
          fetched_at: Math.floor(now / 1000),
          rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: Math.floor((now + 3600_000) / 1000) } },
          rate_limit_reset_credits: { available_count: 2 },
        });
      }
      if (path.endsWith('/reset-quota') && method === 'POST') {
        return Response.json({ code: 400, message: 'bad request' }, { status: 400 });
      }
      if (path.endsWith('/today-stats')) return ok({});
      throw new Error(`Unexpected fixture route ${path}`);
    },
  });

  const failed = await service.getUsage({ accountId: '1', force: true });
  assert.equal(quotaCalls, 1);
  assert.ok(failed.error);

  // Immediately retrying within errorRetryMs (3s) is throttled to prevent upstream hammering.
  now += 1_000;
  failQuota = false;
  const throttled = await service.getUsage({ accountId: '1', force: true });
  assert.equal(quotaCalls, 1);
  assert.ok(throttled.cooldownRemainingSec > 0);

  // Once errorRetryMs elapses, forced retry proceeds immediately.
  now += 2_500;
  const retried = await service.getUsage({ accountId: '1', force: true });
  assert.equal(quotaCalls, 2);
  assert.equal(retried.cooldownRemainingSec, 0);
  assert.equal(retried.error, null);
  assert.equal(retried.windows[0].usedPercent, 25);

  await assert.rejects(service.resetQuota({ accountId: '1', expectedCredits: 2 }), { statusCode: 400 });
  const afterReject = await service.getUsage({ accountId: '1', detail: true });
  assert.equal(afterReject.resetPending, false);
  const saved = new Map(JSON.parse(await readFile(resetFile, 'utf8')));
  assert.equal(saved.has('1'), false);
});

test('Sub2API supports both OpenAI and Antigravity groups, strips 68KB quota details, uses batch today-stats, and suppresses external email wakeup', async () => {
  let now = Date.now();
  const calls = { accounts: 0, batchToday: 0, singleToday: 0, openaiQuota: 0, agyUsage: 0 };
  const ok = (data) => Response.json({ code: 0, data });

  const { service } = makeTestService({
    now: () => now,
    isEmailManagedExternally: (email) => email === 'shared-agy@example.com',
    fetchImpl: async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/accounts')) {
        calls.accounts++;
        return ok({
          items: [
            {
              id: 1,
              name: 'OpenAI-1',
              platform: 'openai',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              rate_limit_reset_at: new Date(now + 86400_000).toISOString(),
              groups: [{ id: 2, name: 'OpenAI', platform: 'openai' }],
            },
            {
              id: 7,
              name: 'antigravity1',
              platform: 'antigravity',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              credentials: { email: 'shared-agy@example.com' },
              groups: [{ id: 3, name: 'Antigravity', platform: 'antigravity' }],
            },
          ],
          pages: 1,
        });
      }
      if (pathname.endsWith('/today-stats/batch')) {
        calls.batchToday++;
        const sent = JSON.parse(init.body);
        assert.deepEqual(sent.account_ids, [1, 7]);
        return ok({
          stats: {
            '1': { requests: 5, tokens: 1000, standard_cost: 0.2, upstream_errors: 0 },
            '7': { requests: 31, tokens: 2521573, standard_cost: 0.51, upstream_errors: 0 },
          },
        });
      }
      if (pathname.endsWith('/today-stats')) {
        calls.singleToday++;
        return ok({ requests: 0, tokens: 0, standard_cost: 0, upstream_errors: 0 });
      }
      if (pathname.endsWith('/openai/accounts/1/quota')) {
        calls.openaiQuota++;
        return ok({
          fetched_at: Math.floor(now / 1000),
          rate_limit: {
            allowed: true,
            primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: Math.floor((now + 5 * 3600_000) / 1000) },
            secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor((now + 5 * 86400_000) / 1000) },
          },
        });
      }
      if (pathname.endsWith('/accounts/7/usage')) {
        calls.agyUsage++;
        return ok({
          updated_at: new Date(now).toISOString(),
          subscription_tier: 'PRO',
          ai_credits: [{ credit_type: 'GOOGLE_ONE_AI', minimum_balance: 50 }],
          antigravity_quota_details: { HUGE_BLOB: 'X'.repeat(40_000) },
          antigravity_quota: { 'gemini-2.5-flash': { utilization: 3.5 } },
          antigravity_quota_groups: [
            {
              key: 'gemini',
              name: 'Gemini Models',
              description: 'Models within this group: Gemini Helium, Gemini Hydrogen',
              windows: [
                { window: '5h', utilization: 3.5, resets_at: new Date(now + 4 * 3600_000).toISOString() },
                { window: 'weekly', utilization: 44.5, resets_at: new Date(now + 5 * 86400_000).toISOString() },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected fixture route ${pathname}`);
    },
  });

  await service.sampleOnce();
  assert.deepEqual(calls, {
    accounts: 1,
    batchToday: 1,
    singleToday: 0,
    openaiQuota: 1,
    agyUsage: 1,
  });

  // Switch between OpenAI and Antigravity 2 min later: 0 extra upstream requests.
  now += 2 * 60_000;
  const o1 = await service.getUsage({ accountId: '1', detail: false });
  const a7 = await service.getUsage({ accountId: '7', detail: false });
  assert.deepEqual(calls, {
    accounts: 1,
    batchToday: 1,
    singleToday: 0,
    openaiQuota: 1,
    agyUsage: 1,
  });

  // OpenAI stale rateLimitUntil reconciled against live fresh quota!
  assert.equal(o1.effectiveStatus.code, 'available');
  assert.equal(o1.effectiveStatus.staleRateLimit, true);
  assert.deepEqual(o1.groups.map((g) => `${g.name}:${g.count}`), ['OpenAI:1', 'Antigravity:1']);

  // Antigravity payload stripped HUGE_BLOB and exposes clean quota groups + external-management suppression.
  assert.equal(JSON.stringify(a7).includes('HUGE_BLOB'), false);
  assert.equal(a7.activePlatform, 'antigravity');
  assert.equal(a7.plan, 'PRO');
  assert.equal(a7.supportsReset, false);
  assert.equal(a7.wakeupSuppressedReason, 'managed-by-local-agy');
  assert.equal(a7.aiCredits[0].minimumBalance, 50);
  assert.equal(a7.today.requests, 31);
  assert.equal(a7.quotaGroups[0].name, 'Gemini Models');

  // Render Sub2API HTML for both overview & Antigravity detail.
  const agyDetailHtml = renderSub2ApiHtml({
    accountId: '7',
    accounts: a7.accounts,
    groups: a7.groups,
    groupKey: 'all',
    data: a7,
    admin: true,
  }, { detail: true });
  assert.match(agyDetailHtml, /Sub2API 控制面板/);
  assert.match(agyDetailHtml, /data-action="select-sub2api-group"/);
  assert.match(agyDetailHtml, /Gemini Models/);
  assert.match(agyDetailHtml, /Antigravity PRO/);
  assert.match(agyDetailHtml, /≥50 点/);
  assert.match(agyDetailHtml, /已在本地 Antigravity 面板纳管/);

  const openaiDetailHtml = renderSub2ApiHtml({
    accountId: '1',
    accounts: o1.accounts,
    groups: o1.groups,
    groupKey: 'all',
    data: o1,
    admin: true,
  }, { detail: true });
  assert.match(openaiDetailHtml, /清除旧限流标记/);
  assert.match(openaiDetailHtml, /data-action="sub2api-recover" data-value="rate-limit"/);

  // Frontend selection cache check.
  const cache = new Map([['7', { data: a7, error: null, fetchedMs: now - 10_000, detail: false }]]);
  const hit = resolveSub2ApiSelection({ accountId: '1', data: o1, cache, accounts: o1.accounts }, '7', { detail: false, now, maxAgeMs: 60_000 });
  assert.equal(hit.shouldFetch, false);
  assert.equal(hit.showLoading, false);
  service.dispose();
});

test('wakeup filters non-standard models, parses SSE without leaking reply text, distinguishes 401/403, and enforces cooldown', async () => {
  assert.equal(
    selectLightestCodexModel([
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
      { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
      { id: 'gpt-image-1', name: 'GPT Image 1' },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
    ]),
    'gpt-5.4-mini'
  );
  assert.equal(
    selectLightestCodexModel([
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
      { id: 'gpt-image-1', name: 'GPT Image 1' },
    ]),
    null
  );
  assert.equal(
    selectLightestAntigravityModel([
      { id: 'gemini-pro-high', name: 'Gemini Pro High' },
      { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
    ]),
    'gemini-2.5-flash-lite'
  );

  const ok = (data) => Response.json({ code: 0, data });
  const testCalls = [];
  const { service, wakeupFile } = makeTestService({
    fetchImpl: async (url, init = {}) => {
      const pathname = new URL(url).pathname;
      if (pathname.endsWith('/accounts')) {
        return ok({
          items: [
            { id: 1, name: 'Ok', platform: 'openai', type: 'oauth', status: 'active', schedulable: true },
            { id: 2, name: 'Err', platform: 'openai', type: 'oauth', status: 'active', schedulable: true },
            { id: 3, name: 'Eof', platform: 'openai', type: 'oauth', status: 'active', schedulable: true },
            { id: 10, name: 'Forbidden', platform: 'openai', type: 'oauth', status: 'active', schedulable: true },
            { id: 11, name: 'Invalid', platform: 'openai', type: 'oauth', status: 'active', schedulable: true },
          ],
          pages: 1,
        });
      }
      if (pathname.endsWith('/models')) {
        return ok([{ id: 'codex-auto-review', display_name: 'Review' }, { id: 'gpt-5.4-mini', display_name: 'Mini' }]);
      }
      if (pathname.endsWith('/test')) {
        const id = pathname.match(/\/accounts\/(\d+)/)[1];
        testCalls.push({ id, modelId: JSON.parse(init.body).model_id });
        if (id === '1') {
          return new Response(
            'data: {"type":"content","content":"SECRET_REPLY"}\n\ndata: {"type":"test_complete","success":true}\n\n',
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
          );
        }
        if (id === '2') {
          return new Response('data: {"type":"error","error":"upstream rate limited"}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (id === '3') {
          return new Response('data: {"type":"content","content":"SECRET_REPLY"}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (id === '10') {
          return Response.json({ code: 'FORBIDDEN', message: '管理密钥未获此操作权限', data: 'SECRET_REPLY' }, { status: 403 });
        }
        if (id === '11') {
          return Response.json({ code: 'INVALID_ADMIN_KEY', message: 'Invalid admin API key' }, { status: 401 });
        }
      }
      throw new Error(`Unexpected fixture route ${pathname}`);
    },
  });

  const okRes = await service.wakeupAccount({ accountId: '1', trigger: 'manual' });
  assert.equal(okRes.succeeded, true);
  assert.equal(okRes.modelLabel, 'gpt-5.4-mini');
  assert.equal(JSON.stringify(okRes).includes('SECRET_REPLY'), false);

  const cdRes = await service.wakeupAccount({ accountId: '1', trigger: 'manual' });
  assert.equal(cdRes.skipped, true);
  assert.ok(cdRes.cooldownRemainingSec > 0);

  const errRes = await service.wakeupAccount({ accountId: '2', trigger: 'manual' });
  assert.equal(errRes.succeeded, false);
  assert.match(errRes.error, /upstream rate limited/);

  const eofRes = await service.wakeupAccount({ accountId: '3', trigger: 'manual' });
  assert.equal(eofRes.succeeded, false);
  assert.match(eofRes.error, /中断/);

  const res403 = await service.wakeupAccount({ accountId: '10', trigger: 'manual' });
  assert.match(res403.error, /Full Access/);
  assert.match(res403.error, /管理密钥未获此操作权限/);

  const res401 = await service.wakeupAccount({ accountId: '11', trigger: 'manual' });
  assert.match(res401.error, /凭据未通过认证/);
  assert.doesNotMatch(res401.error, /Full Access/);

  const persisted = await readFile(wakeupFile, 'utf8');
  assert.equal(persisted.includes('SECRET_REPLY'), false);
  assert.equal((await stat(wakeupFile)).mode & 0o777, 0o600);
  service.dispose();
});

test('sampleOnce refreshes quota on subsequent tick, ignores stale batch overwrite, scopes multi-pool wakeup anchors, rejects unknown reset account with 404, and renders third platform via adapter metadata', async () => {
  let now = Date.parse('2026-12-25T10:00:00Z');
  const calls = { accounts: 0, quota: 0, batch: 0, singleToday: 0 };
  let singleFinished = false;
  let resolveBatch;
  const ok = (data) => Response.json({ code: 0, data });

  const thirdAdapter = {
    platform: 'anthropic_custom',
    displayName: 'Claude Gateway',
    quotaLayout: 'grouped',
    creditLabel: 'Custom Credits',
    supportsReset: false,
    supportsWakeup: true,
    supportsExternalSuppression: false,
    primaryWeeklyWindowId: 'main:7d',
    formatPlanLabel: (p) => (p ? `Custom ${p}` : ''),
    matchesAccount: (a) => a?.platform === 'anthropic_custom' && a?.type === 'oauth',
    normalizeAccount: () => ({ weeklyUsed: null, weeklyResetAt: null, weeklyUpdatedAt: null }),
    async fetchQuota() {
      calls.quota++;
      return {
        platform: 'anthropic_custom',
        fetchedAt: new Date(now).toISOString(),
        email: null,
        plan: 'Team',
        rateLimitAllowed: null,
        credits: { hasCredits: true, unlimited: false, balance: '42.00' },
        aiCredits: null,
        resetCredits: null,
        quotaGroups: [
          {
            key: 'poolA',
            name: 'Pool A',
            description: 'Models within this group: Model A',
            windows: [
              { id: 'poolA:5h', label: '5 小时额度', poolKey: 'poolA', poolName: 'Pool A', isWeekly: false, usedPercent: 0, resetAt: new Date(now + 5 * 3600_000 - 2_000).toISOString() },
              { id: 'poolA:7d', label: '每周额度', poolKey: 'poolA', poolName: 'Pool A', isWeekly: true, usedPercent: 0, resetAt: new Date(now + 7 * 86400_000 - 2_000).toISOString() },
            ],
          },
          {
            key: 'poolB',
            name: 'Pool B',
            description: 'Models within this group: Model B',
            windows: [
              { id: 'poolB:5h', label: '5 小时额度', poolKey: 'poolB', poolName: 'Pool B', isWeekly: false, usedPercent: 0, resetAt: new Date(now + 5 * 3600_000 - 2_000).toISOString() },
              { id: 'poolB:7d', label: '每周额度', poolKey: 'poolB', poolName: 'Pool B', isWeekly: true, usedPercent: 0, resetAt: new Date(now + 7 * 86400_000 - 2_000).toISOString() },
            ],
          },
        ],
        windows: [
          { id: 'poolA:5h', label: '5 小时额度', poolKey: 'poolA', poolName: 'Pool A', isWeekly: false, usedPercent: 0, resetAt: new Date(now + 5 * 3600_000 - 2_000).toISOString() },
          { id: 'poolA:7d', label: '每周额度', poolKey: 'poolA', poolName: 'Pool A', isWeekly: true, usedPercent: 0, resetAt: new Date(now + 7 * 86400_000 - 2_000).toISOString() },
          { id: 'poolB:5h', label: '5 小时额度', poolKey: 'poolB', poolName: 'Pool B', isWeekly: false, usedPercent: 0, resetAt: new Date(now + 5 * 3600_000 - 2_000).toISOString() },
          { id: 'poolB:7d', label: '每周额度', poolKey: 'poolB', poolName: 'Pool B', isWeekly: true, usedPercent: 0, resetAt: new Date(now + 7 * 86400_000 - 2_000).toISOString() },
        ],
      };
    },
    resetQuota: null,
    selectWakeupModel: () => 'model-a',
    doubleFullPairs: (ws) => [
      { poolKey: 'poolA', fiveHour: ws[0], weekly: ws[1] },
      { poolKey: 'poolB', fiveHour: ws[2], weekly: ws[3] },
    ],
  };

  const { createAdapterRegistry } = await import('../lib/sub2api/adapters/index.mjs');
  const registry = createAdapterRegistry();
  registry.register(thirdAdapter);

  const client = new Sub2ApiClient({
    baseUrl: 'http://sub2api.local/api/v1',
    readKey: async () => 'fixture',
    fetchImpl: async (url) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/accounts')) {
        calls.accounts++;
        return ok({
          items: [{ id: 9, name: 'Custom9', platform: 'anthropic_custom', type: 'oauth', status: 'active', schedulable: true }],
          pages: 1,
        });
      }
      if (p.endsWith('/today-stats/batch')) {
        calls.batch++;
        if (calls.batch === 2) {
          return new Promise((resolve) => { resolveBatch = resolve; });
        }
        return ok({ stats: { '9': { requests: 1, tokens: 10, standard_cost: 0.01, upstream_errors: 0 } } });
      }
      if (p.endsWith('/today-stats')) {
        calls.singleToday++;
        singleFinished = true;
        return ok({ requests: 99, tokens: 990, standard_cost: 0.99, upstream_errors: 0 });
      }
      if (p.endsWith('/models')) return ok([{ id: 'model-a', display_name: 'Model A' }]);
      if (p.endsWith('/test')) {
        return new Response('data: {"type":"test_complete","success":true}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected ${p}`);
    },
  });

  const service = createSub2ApiService({
    client,
    adapters: registry,
    historyStore: createQuotaHistoryStore(join(scratch, 'third-hist.jsonl'), { now: () => now }),
    resetStore: new QuotaResetStore(join(scratch, 'third-reset.json')),
    wakeupStore: createAccountWakeupStore(join(scratch, 'third-wake.json'), { now: () => now }),
    now: () => now,
  });

  // 1. First tick succeeds; second tick 5m later (minus latency) MUST refresh quota & accounts.
  await service.sampleOnce();
  assert.deepEqual(calls, { accounts: 1, quota: 1, batch: 1, singleToday: 0 });
  now += 5 * 60_000 - 2_000;
  const secondTick = service.sampleOnce();
  await new Promise((r) => setTimeout(r, 15));
  // Concurrent forced refresh updates today-stats to 99 while batch #2 is still in flight.
  await service.getUsage({ accountId: '9', force: true });
  assert.equal(singleFinished, true);
  // Delayed stale batch resolves with requests=1 — generation guard must reject overwriting 99.
  resolveBatch(ok({ stats: { '9': { requests: 1, tokens: 10, standard_cost: 0.01, upstream_errors: 0 } } }));
  await secondTick;
  assert.ok(calls.accounts >= 2);
  assert.ok(calls.quota >= 2);
  const afterRace = await service.getUsage({ accountId: '9' });
  assert.equal(afterRace.today.requests, 99);

  // 2. Wakeup scoped to poolA marks only poolA active, leaving poolB pending.
  const wakeA = await service.wakeupAccount({ accountId: '9', poolKey: 'poolA', trigger: 'manual' });
  assert.equal(wakeA.succeeded, true);
  const afterWake = await service.getUsage({ accountId: '9' });
  const poolA5h = afterWake.windows.find((w) => w.id === 'poolA:5h');
  const poolB5h = afterWake.windows.find((w) => w.id === 'poolB:5h');
  assert.equal(poolA5h.timerState, 'active');
  assert.equal(poolB5h.timerState, 'pending');

  // 3. Third platform renders grouped layout + custom planLabel + custom creditLabel with zero view hardcoding.
  const html = renderSub2ApiHtml({
    accountId: '9',
    accounts: afterWake.accounts,
    groups: afterWake.groups,
    groupKey: 'all',
    data: afterWake,
    admin: true,
  }, { detail: true });
  assert.match(html, /Pool A/);
  assert.match(html, /Pool B/);
  assert.match(html, /Custom Team/);
  assert.match(html, /Custom Credits/);
  assert.match(html, /42\.00/);

  // 4. Unknown accountId on resetQuota strictly rejects with 404 (never falls back to openai adapter).
  await assert.rejects(
    service.resetQuota({ accountId: '999', expectedCredits: 1 }),
    { statusCode: 404 }
  );

  // 5. Forced getUsage on unknown accountId strictly rejects with 404.
  await assert.rejects(
    service.getUsage({ accountId: '999', force: true }),
    { statusCode: 404 }
  );

  // 6. Server-side getUsage strips adminUrl for non-admin sessions, and non-admin detail HTML omits adminUrl.
  const nonAdminUsage = await service.getUsage({ accountId: '9', detail: true, isAdmin: false });
  assert.equal(nonAdminUsage.adminUrl, null);
  const nonAdminHtml = renderSub2ApiHtml({
    accountId: '9',
    accounts: afterWake.accounts,
    groups: afterWake.groups,
    groupKey: 'all',
    data: { ...afterWake, adminUrl: 'https://sub2api.example.invalid/admin/accounts' },
    admin: false,
  }, { detail: true });
  assert.doesNotMatch(nonAdminHtml, /sub2api\.example\.invalid/);

  service.dispose();
});

test('CacheCell handles sync throw cleanly; Sub2API handles multi-pool model selection, independent auto-weekly cooldowns, empty-group platform key, and page-limit/error guards', async () => {
  // 1. CacheCell sync throw must not wedge inFlight and must throttle force retries within errorRetryMs.
  let clock = 100_000;
  const cell = new CacheCell();
  let attempts = 0;
  await cell.load(
    () => {
      attempts++;
      throw new Error('sync boom');
    },
    { force: true, errorRetryMs: 3_000, now: () => clock }
  );
  assert.equal(attempts, 1);
  assert.equal(cell.inFlight, null);
  assert.ok(cell.error);

  clock += 1_000;
  await cell.load(() => { attempts++; return 'ok'; }, { force: true, errorRetryMs: 3_000, now: () => clock });
  assert.equal(attempts, 1);
  clock += 2_500;
  await cell.load(() => { attempts++; return 'ok'; }, { force: true, errorRetryMs: 3_000, now: () => clock });
  assert.equal(attempts, 2);
  assert.equal(cell.data, 'ok');
  assert.equal(cell.error, null);

  // 2. Antigravity pool-scoped model selection strictly isolates gemini vs claude pools.
  const agyModels = [
    { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
    { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' },
  ];
  assert.equal(selectLightestAntigravityModel(agyModels, 'gemini'), 'gemini-2.5-flash-lite');
  assert.equal(selectLightestAntigravityModel(agyModels, 'claude'), 'claude-haiku-4-5');
  assert.equal(selectLightestAntigravityModel([{ id: 'gemini-2.5-flash-lite', name: 'Gemini' }], 'claude'), null);

  // 3. Multi-pool Antigravity account with empty groups: platform:antigravity key matches filterAccountsByGroup,
  // per-pool wakeups run independently without cross-pool cooldown bleed, and per-pool buttons render.
  let now = Date.parse('2026-12-25T12:00:00Z');
  const testedModels = [];
  const ok = (data) => Response.json({ code: 0, data });

  const { service } = makeTestService({
    now: () => now,
    fetchImpl: async (url, init = {}) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/accounts')) {
        return ok({
          items: [
            {
              id: 7,
              name: 'AgyMulti',
              platform: 'antigravity',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              credentials: { email: 'multi@example.com' },
              groups: [],
            },
          ],
          pages: 1,
        });
      }
      if (p.endsWith('/today-stats/batch')) return ok({ stats: { '7': { requests: 0, tokens: 0, standard_cost: 0, upstream_errors: 0 } } });
      if (p.endsWith('/today-stats')) return ok({ requests: 0, tokens: 0, standard_cost: 0, upstream_errors: 0 });
      if (p.endsWith('/models')) {
        return ok(agyModels.map((m) => ({ id: m.id, display_name: m.name })));
      }
      if (p.endsWith('/accounts/7/usage')) {
        return ok({
          updated_at: new Date(now).toISOString(),
          subscription_tier: 'PRO',
          antigravity_quota_groups: [
            {
              key: 'gemini',
              name: 'Gemini Models',
              windows: [
                { window: '5h', utilization: 0, resets_at: new Date(now + 5 * 3600_000 - 1_000).toISOString() },
                { window: 'weekly', utilization: 0, resets_at: new Date(now + 7 * 86400_000 - 1_000).toISOString() },
              ],
            },
            {
              key: 'claude',
              name: 'Claude & GPT',
              windows: [
                { window: '5h', utilization: 0, resets_at: new Date(now + 5 * 3600_000 - 1_000).toISOString() },
                { window: 'weekly', utilization: 0, resets_at: new Date(now + 7 * 86400_000 - 1_000).toISOString() },
              ],
            },
          ],
        });
      }
      if (p.endsWith('/test')) {
        testedModels.push(JSON.parse(init.body).model_id);
        return new Response('data: {"type":"test_complete","success":true}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected ${p}`);
    },
  });

  await service.sampleOnce();
  const usage = await service.getUsage({ accountId: '7' });
  assert.equal(usage.groups[0].key, 'platform:antigravity');
  assert.equal(filterAccountsByGroup(usage.accounts, usage.groups[0].key).length, 1);

  // Trigger auto-weekly on gemini, then claude immediately — claude MUST NOT be blocked by gemini's 6-day cooldown!
  const wGem = await service.wakeupAccount({ accountId: '7', poolKey: 'gemini', trigger: 'auto-weekly' });
  assert.equal(wGem.succeeded, true);
  assert.equal(wGem.modelLabel, 'gemini-2.5-flash-lite');

  const wClaude = await service.wakeupAccount({ accountId: '7', poolKey: 'claude', trigger: 'auto-weekly' });
  assert.equal(wClaude.succeeded, true);
  assert.equal(wClaude.modelLabel, 'claude-haiku-4-5');
  assert.deepEqual(testedModels, ['gemini-2.5-flash-lite', 'claude-haiku-4-5']);

  // Second auto-weekly on gemini IS blocked by cooldown.
  const wGemAgain = await service.wakeupAccount({ accountId: '7', poolKey: 'gemini', trigger: 'auto-weekly' });
  assert.equal(wGemAgain.skipped, true);

  // Rendered HTML exposes per-pool wakeup buttons and per-pool wakeup statuses.
  const afterBoth = await service.getUsage({ accountId: '7' });
  assert.ok(afterBoth.wakeupByPool.gemini);
  assert.ok(afterBoth.wakeupByPool.claude);
  const groupedHtml = renderSub2ApiHtml({
    accountId: '7',
    accounts: afterBoth.accounts,
    groups: afterBoth.groups,
    groupKey: 'all',
    data: afterBoth,
    admin: true,
  });
  assert.match(groupedHtml, /data-action="sub2api-wakeup" data-value="gemini"/);
  assert.match(groupedHtml, /data-action="sub2api-wakeup" data-value="claude"/);
  service.dispose();

  // 4. Excessive pagination (>20 pages) fails safely with 502; resetQuota surfaces accounts load error (not 404).
  const { service: badSvc } = makeTestService({
    fetchImpl: async () => ok({ items: [], pages: 99 }),
  });
  await assert.rejects(() => badSvc.getUsage({}), { statusCode: 502 });
  await assert.rejects(() => badSvc.resetQuota({ accountId: '1', expectedCredits: 1 }), { statusCode: 502 });
  badSvc.dispose();

  // 5. filterAccountsByGroup only matches platform:<platform> fallback for accounts with empty groups (P2-3).
  const mixedAccounts = [
    { id: '1', platform: 'antigravity', groups: [] },
    { id: '2', platform: 'antigravity', groups: [{ key: 'group:1', name: 'Agy Group' }] },
  ];
  assert.deepEqual(filterAccountsByGroup(mixedAccounts, 'platform:antigravity').map((a) => a.id), ['1']);
  assert.deepEqual(filterAccountsByGroup(mixedAccounts, 'group:1').map((a) => a.id), ['2']);

  // 6. Grouped Antigravity account with empty quota cache rejects wakeup without poolKey with 400 (no poison record, P2-2).
  const { service: coldGroupedSvc, wakeupFile: coldWakeFile } = makeTestService({
    fetchImpl: async (url) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/accounts')) {
        return ok({
          items: [{ id: 7, name: 'ColdAgy', platform: 'antigravity', type: 'oauth', status: 'active', schedulable: true, groups: [] }],
          pages: 1,
        });
      }
      throw new Error(`Unexpected ${p}`);
    },
  });
  await assert.rejects(
    () => coldGroupedSvc.wakeupAccount({ accountId: '7', trigger: 'manual' }),
    { statusCode: 400 }
  );
  await assert.rejects(() => stat(coldWakeFile), { code: 'ENOENT' });
  coldGroupedSvc.dispose();

  // 7. Streaming SSE testAccount discards huge content chunks incrementally and survives post-complete close.
  const encoder = new TextEncoder();
  const streamClient = new Sub2ApiClient({
    baseUrl: 'http://sub2api.local/api/v1',
    readKey: async () => 'k',
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`data: {"type":"content","content":"${'S'.repeat(80_000)}"}\n\n`));
            controller.enqueue(encoder.encode('data: {"type":"test_complete","success":true}\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      ),
  });
  assert.deepEqual(await streamClient.testAccount('1', 'gpt-5.4-mini'), { ok: true });

  // 8. QuotaResetStore exposes balance-stale after 60s when confirmed reset credit count never drops, allowing ack recovery.
  const staleResetFile = join(scratch, 'balance-stale.json');
  const staleStore = new QuotaResetStore(staleResetFile);
  const tStart = Date.parse('2026-12-25T10:00:00Z');
  staleStore.save('1', { credits: 3, startedAt: tStart, confirmed: true });
  assert.equal(
    staleStore.pendingReason('1', { resetCredits: 3, fetchedAt: new Date(tStart + 30_000).toISOString() }),
    'balance'
  );
  assert.equal(
    staleStore.pendingReason('1', { resetCredits: 3, fetchedAt: new Date(tStart + 65_000).toISOString() }),
    'balance-stale'
  );
  const staleHtml = detailHtml(
    { supportsReset: true, resetCredits: 3, resetPending: true, resetPendingReason: 'balance-stale' },
    { admin: true }
  );
  assert.match(staleHtml, /data-action="sub2api-reset-ack-ask"/);
});

test('Sub2API surfaces credentials.subscription_expires_at on paid plans, hides it on free plans, and renders expiry badges & switcher hints', async () => {
  const fixedNow = Date.parse('2026-12-29T18:00:00Z');
  const ok = (data) => new Response(JSON.stringify({ code: 0, data }), { status: 200 });
  const soonIso = '2027-01-01T18:00:00.000Z';
  const laterIso = '2027-01-20T18:00:00.000Z';
  const expiredIso = '2026-12-28T18:00:00.000Z';

  const { service } = makeTestService({
    now: () => fixedNow,
    fetchImpl: async (url) => {
      const p = new URL(url).pathname;
      if (p.endsWith('/accounts')) {
        return ok({
          pages: 1,
          items: [
            {
              id: 1,
              name: 'PlusSoon',
              platform: 'openai',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              expires_at: null,
              credentials: { plan_type: 'plus', subscription_expires_at: soonIso, email: 'soon@example.invalid' },
            },
            {
              id: 2,
              name: 'PlusLater',
              platform: 'openai',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              expires_at: null,
              credentials: { plan_type: 'plus', subscription_expires_at: laterIso, email: 'later@example.invalid' },
            },
            {
              id: 3,
              name: 'FreeStale',
              platform: 'openai',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              expires_at: null,
              credentials: { plan_type: 'free', subscription_expires_at: expiredIso, email: 'free@example.invalid' },
            },
            {
              id: 4,
              name: 'Downgraded',
              platform: 'openai',
              type: 'oauth',
              status: 'active',
              schedulable: true,
              expires_at: null,
              // /admin/accounts still caches old 'plus', while live /quota reports 'free'.
              credentials: { plan_type: 'plus', subscription_expires_at: laterIso, email: 'down@example.invalid' },
            },
          ],
        });
      }
      if (p.includes('/quota')) {
        const planType = p.includes('/3/') || p.includes('/4/') ? 'free' : 'plus';
        return ok({ fetched_at: Math.floor(fixedNow / 1000), plan_type: planType, rate_limit: { allowed: true } });
      }
      if (p.includes('/today-stats')) {
        return ok({ requests: 0, tokens: 0, upstream_errors: 0, standard_cost: 0 });
      }
      throw new Error(`Unexpected ${p}`);
    },
  });

  try {
    const usage = await service.getUsage({ accountId: '1' });
    assert.equal(usage.subscriptionExpiresAt, soonIso);
    assert.equal(usage.accounts.find((a) => a.id === '1').subscriptionExpiresAt, soonIso);
    assert.equal(usage.accounts.find((a) => a.id === '2').subscriptionExpiresAt, laterIso);
    // Free plan suppresses potentially stale cached subscription_expires_at.
    assert.equal(usage.accounts.find((a) => a.id === '3').subscriptionExpiresAt, null);

    // Raw expiresAt remains null so account status stays available (not falsely marked expired).
    assert.equal(usage.effectiveStatus.code, 'available');

    const overviewHtml = renderSub2ApiHtml({
      accountId: '1',
      accounts: usage.accounts,
      groups: usage.groups,
      groupKey: 'all',
      data: usage,
      admin: false,
    });
    assert.match(overviewHtml, /datetime="2027-01-01T18:00:00\.000Z"/);
    assert.match(overviewHtml, /到期/);
    assert.match(overviewHtml, /01\/01 到期|01\/02 到期/);
    // Free account #3 should not show an expiry label in its switcher tab.
    const freeTabMatch = overviewHtml.match(/data-value="3"[\s\S]*?<\/button>/);
    assert.ok(freeTabMatch);
    assert.doesNotMatch(freeTabMatch[0], /已到期|到期/);

    const freeUsage = await service.getUsage({ accountId: '3' });
    assert.equal(freeUsage.subscriptionExpiresAt, null);

    // Live /quota plan_type ('free') overrides stale /admin/accounts plan_type ('plus') and suppresses expiry.
    const downgradedUsage = await service.getUsage({ accountId: '4' });
    assert.equal(downgradedUsage.plan, 'free');
    assert.equal(downgradedUsage.planLabel, 'ChatGPT Free');
    assert.equal(downgradedUsage.subscriptionExpiresAt, null);
    assert.equal(downgradedUsage.accounts.find((a) => a.id === '4').plan, 'free');
    assert.equal(downgradedUsage.accounts.find((a) => a.id === '4').subscriptionExpiresAt, null);
  } finally {
    service.dispose();
  }
});

test('Sub2API: public gateway version is bounded, keyless, coalesced and optional', async t => {
  let clock = Date.now();
  const calls = [];
  const replies = [
    { version: 'v0.2.33', latest_version: '1.2.3', other: 'SECRET' },
    { version: 'not-a-version', latest_version: '1.2.3' },
    { other: 'x'.repeat(128 * 1024), version: '0.2.34' },
  ];
  const { service } = makeTestService({ now: () => clock, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return Response.json({ code: 0, data: replies.shift() });
  } });
  t.after(() => service.dispose());
  const expected = { version: '0.2.33' };
  assert.deepEqual(await Promise.all([service.getVersion(), service.getVersion()]), [expected, expected]);
  assert.deepEqual(await service.getVersion(), expected);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://sub2api.local/api/v1/settings/public');
  assert.deepEqual(calls[0].options.headers, { Accept: 'application/json' });
  assert.equal(calls[0].options.redirect, 'error');
  for (let i = 0; i < 2; i++) {
    clock += 301_000;
    assert.deepEqual(await service.getVersion(), { version: null });
  }
  assert.equal(calls.length, 3);
  service.dispose();
  assert.ok(calls[2].options.signal.aborted);
});
