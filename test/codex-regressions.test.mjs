import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { codexUsagePath, renderCodexHtml } from '../public/codex.js';
import { resolveCodexSelection } from '../public/widget.js';

const scratch = await mkdtemp(join(tmpdir(), 'beszel-codex-test-'));
after(() => rm(scratch, { recursive: true, force: true }));
process.env.HISTORY_FILE = join(scratch, 'history.jsonl');
process.env.CODEX_QUOTA_HISTORY_FILE = join(scratch, 'quota.jsonl');
process.env.CREDENTIALS_DIRECTORY = scratch;
process.env.AUTO_WEEKLY_WAKEUP_JITTER_MIN_MS = '20';
process.env.AUTO_WEEKLY_WAKEUP_JITTER_MAX_MS = '40';
process.env.MANUAL_WAKEUP_COOLDOWN_MS = '15000';
process.env.AUTO_WEEKLY_WAKEUP_COOLDOWN_MS = String(6 * 24 * 60 * 60_000);
process.env.AUTO_WEEKLY_WAKEUP_RETRY_MS = String(6 * 60 * 60_000);
const { createCodexQuotaHistory } = await import('../lib/codex-quota-history.mjs');

function detail(data, admin = false) {
  const accounts = data.accounts || [{ id: '1', name: 'Test account' }];
  return renderCodexHtml({ accountId: '1', accounts, data, admin }, { detail: true });
}

test('detail and account query parameters work without URLSearchParams.size', (t) => {
  t.mock.getter(URLSearchParams.prototype, 'size', () => undefined);
  assert.equal(codexUsagePath({}), '/_agy/codex/usage');
  assert.equal(codexUsagePath({ accountId: '2', detail: true }), '/_agy/codex/usage?account=2&detail=1');
  assert.equal(codexUsagePath({ accountId: '2', detail: true, force: true }), '/_agy/codex/refresh?account=2&detail=1');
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
  const history = createCodexQuotaHistory(historyFile);
  const pathSegments = (data) => {
    const path = detail({ quotaHistory: data }).match(/class="agy-codex-quota-chart"[^]*?<path d="([^"]+)"/)[1];
    return path.match(/M/g).length;
  };
  const beforeReset = history.details('1', null, now);
  assert.equal(beforeReset.windows[0].burnPctPerHour, 30);
  assert.equal(pathSegments(beforeReset), 1);

  const quota = { fetchedAt: new Date(now).toISOString(), windows: windows(2, resetAt + 5 * 60 * minute) };
  const afterReset = history.details('1', quota, now);
  // The reset and the last old point fall in the same chart bucket.
  assert.equal(afterReset.windows[0].points.length, 4);
  assert.equal(afterReset.windows[0].burnPctPerHour, null);
  assert.equal(pathSegments(afterReset), 2);

  quota.windows = windows(2, resetAt);
  const afterEarlyReset = history.details('1', quota, now);
  assert.equal(afterEarlyReset.windows[0].burnPctPerHour, null);
  assert.equal(pathSegments(afterEarlyReset), 2);
});

test('a lost reset response blocks another submission after refresh and restart', async (t) => {
  await writeFile(join(scratch, 'sub2api-codex.key'), 'fixture');
  const stateFile = join(scratch, 'codex-quota-resets.json');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const credits = { '1': 3, '2': 2 };
  const submissions = [];
  const ok = (data) => Response.json({ code: 0, data });
  const accountList = Object.keys(credits).map((id) => ({ id: Number(id), platform: 'openai', type: 'oauth' }));
  let markPosted;
  const posted = new Promise((resolve) => { markPosted = resolve; });
  let dropResponse;
  const lostResponse = new Promise((_, reject) => { dropResponse = reject; });
  t.mock.method(globalThis, 'fetch', async (url, { method }) => {
    const path = new URL(url).pathname;
    const id = path.match(/\/accounts\/(\d+)/)?.[1];
    if (path.endsWith('/accounts')) return ok({ items: accountList, pages: 1 });
    if (path.endsWith('/quota')) return ok({
      fetched_at: Math.floor(now / 1000),
      rate_limit_reset_credits: { available_count: credits[id] },
    });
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
  });

  const { getCodexUsage, resetCodexQuota } = await import('../lib/codex-usage.mjs');
  const body = { accountId: '1', expectedCredits: 3 };
  const first = resetCodexQuota(body);
  await posted;
  try {
    const busy = await getCodexUsage({ accountId: '1', detail: true });
    assert.equal(busy.resetPending, true);
    assert.equal(busy.resetPendingReason, 'in-flight');
    await assert.rejects(resetCodexQuota(body), { statusCode: 409 });
  } finally {
    dropResponse(new Error('Connection closed before the response'));
    assert.deepEqual(await first, { accountId: '1', outcome: 'pending' });
  }

  now += 61_000;
  const usage = await getCodexUsage({ accountId: '1', detail: true });
  assert.equal(usage.resetPending, true);
  assert.equal(usage.resetPendingReason, 'unknown');
  const html = detail({ ...usage, adminUrl: 'https://sub2api.example.invalid/admin/accounts' }, true);
  assert.match(html, /上次重置结果未知/);
  assert.match(html, /前往 Sub2API 核对/);
  assert.doesNotMatch(html, /data-action="codex-reset-(ask|confirm)"/);
  await assert.rejects(resetCodexQuota(body), { statusCode: 409 });

  const restarted = await import('../lib/codex-usage.mjs?restarted');
  now += 61_000;
  credits['1'] = 2;
  assert.equal((await restarted.getCodexUsage({ accountId: '1', detail: true })).resetPendingReason, 'unknown');
  await assert.rejects(restarted.resetCodexQuota({ ...body, expectedCredits: 2 }), { statusCode: 409 });
  assert.deepEqual(submissions, ['1']);

  const other = await restarted.resetCodexQuota({ accountId: '2', expectedCredits: 2 });
  assert.equal(other.outcome, 'confirmed');
  assert.equal((await restarted.getCodexUsage({ accountId: '2', detail: true })).resetPending, false);
  const saved = new Map(JSON.parse(await readFile(stateFile, 'utf8')));
  assert.equal(saved.get('1').confirmed, false);
  assert.equal(saved.has('2'), false);

  const lockedHtml = detail({ ...usage, adminUrl: 'https://sub2api.example.invalid/admin/accounts' }, true);
  assert.match(lockedHtml, /data-action="codex-reset-ack-ask"/);
  const ackConfirmHtml = renderCodexHtml({
    accountId: '1', accounts: [{ id: '1', name: 'Test account' }],
    data: { ...usage, adminUrl: 'https://sub2api.example.invalid/admin/accounts' },
    admin: true, confirmResetAck: '1',
  }, { detail: true });
  assert.match(ackConfirmHtml, /data-action="codex-reset-ack-confirm"/);

  assert.deepEqual(await restarted.acknowledgeCodexReset({ accountId: '1' }), { accountId: '1', cleared: true });
  assert.deepEqual(await restarted.acknowledgeCodexReset({ accountId: '1' }), { accountId: '1', cleared: false });
  assert.equal((await restarted.getCodexUsage({ accountId: '1', detail: true })).resetPending, false);
  const savedAfterAck = new Map(JSON.parse(await readFile(stateFile, 'utf8')));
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
  const history = createCodexQuotaHistory(historyFile);
  const data = history.details('1', null, now);
  const win5h = data.windows[0];
  assert.equal(win5h.burnPctPerHour, 40);
  const html = detail({
    fetchedAt: new Date(now).toISOString(),
    windows: [{ id: '5h', usedPercent: 0, resetAt: new Date(now + 300 * minute).toISOString() }],
    quotaHistory: data,
  });
  const path = html.match(/class="agy-codex-quota-chart"[^]*?<path d="([^"]+)"/)[1];
  assert.equal(path.match(/M/g).length, 1);
  assert.ok((path.match(/L/g) || []).length >= 2);
  assert.match(html, /满额待用 · 尚未开始计时/);
});

test('4xx rejection from reset-quota does not lock account and failed quota retries immediately', async (t) => {
  await writeFile(join(scratch, 'sub2api-codex.key'), 'fixture');
  const stateFile = join(scratch, 'codex-quota-resets.json');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let quotaCalls = 0;
  let failQuota = true;
  const ok = (data) => Response.json({ code: 0, data });
  t.mock.method(globalThis, 'fetch', async (url, { method } = {}) => {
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
  });

  const { getCodexUsage, resetCodexQuota } = await import('../lib/codex-usage.mjs?retryAfterErr');
  const failed = await getCodexUsage({ accountId: '1', force: true });
  assert.equal(quotaCalls, 1);
  assert.ok(failed.error);

  now += 1_000;
  failQuota = false;
  const retried = await getCodexUsage({ accountId: '1', force: true });
  assert.equal(quotaCalls, 2);
  assert.equal(retried.cooldownRemainingSec, 0);
  assert.equal(retried.error, null);
  assert.equal(retried.windows[0].usedPercent, 25);

  await assert.rejects(resetCodexQuota({ accountId: '1', expectedCredits: 2 }), { statusCode: 400 });
  const afterReject = await getCodexUsage({ accountId: '1', detail: true });
  assert.equal(afterReject.resetPending, false);
  const saved = new Map(JSON.parse(await readFile(stateFile, 'utf8')));
  assert.equal(saved.has('1'), false);
});

test('overview shows urgent ETA inline only when needed and overload exposes recovery', () => {
  const accounts = [{
    id: '1', name: 'Test account', status: 'active',
    overloadUntil: new Date(Date.now() + 600_000).toISOString(),
  }];
  const overviewHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    data: {
      accounts,
      fetchedAt: new Date().toISOString(),
      windows: [
        { id: '5h', usedPercent: 60, resetAt: new Date(Date.now() + 3 * 3600_000).toISOString() },
        { id: '7d', usedPercent: 10, resetAt: new Date(Date.now() + 5 * 86400_000).toISOString() },
      ],
      quotaPredictions: {
        '5h': { burnPctPerHour: 30, etaMinutes: 45, willExhaustBeforeReset: true, exhausted: false },
        '7d': { burnPctPerHour: 1, etaMinutes: 9000, willExhaustBeforeReset: false, exhausted: false },
      },
    },
  }, { detail: false });
  assert.match(overviewHtml, /预计 45 分钟后用尽（早于重置）/);
  assert.equal((overviewHtml.match(/agy-eta-inline/g) || []).length, 1);

  const detailHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: true,
    data: { accounts, windows: [] },
  }, { detail: true });
  assert.match(detailHtml, /data-action="codex-recover" data-value="overload"/);
});

test('codex wakeup checks double-full state, parses SSE without leaking reply text, enforces cooldown, auto-activates weekly reset once, and renders UI', async (t) => {
  await writeFile(join(scratch, 'sub2api-codex.key'), 'fixture');
  const codexWakeupFile = join(scratch, 'codex-wakeup-state.json');
  const now = Date.now();
  const {
    isCodexDoubleFullUnstarted,
    selectLightestCodexModel,
    startCodexQuotaSampling,
    updateCodexWakeupConfig,
    wakeupCodexAccount,
    getCodexUsage,
  } = await import('../lib/codex-usage.mjs?wakeupTest');

  // 1. Model selector prefers lightest mini/nano model, skips specialized/non-text models, and guards account health.
  assert.equal(
    selectLightestCodexModel([
      { id: 'gpt-5-codex-max', display_name: 'Max' },
      { id: 'gpt-5.1-pro', display_name: 'Pro' },
      { id: 'gpt-5.1-codex-mini', display_name: 'Codex Mini' },
    ]),
    'gpt-5.1-codex-mini'
  );
  assert.equal(
    selectLightestCodexModel([
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
      { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
      { id: 'gpt-image-1', name: 'GPT Image 1' },
      { id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS' },
      { id: 'gpt-4o-realtime', name: 'GPT-4o Realtime' },
      { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
    ]),
    'gpt-5.4-mini'
  );
  assert.equal(
    selectLightestCodexModel([
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
      { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
      { id: 'gpt-image-1', name: 'GPT Image 1' },
      { id: 'gpt-4o-mini-tts', name: 'GPT-4o Mini TTS' },
      { id: 'gpt-4o-realtime', name: 'GPT-4o Realtime' },
      { id: 'gpt-5.4', name: 'GPT-5.4' },
    ]),
    'gpt-5.4'
  );
  assert.equal(
    selectLightestCodexModel([
      { id: 'codex-auto-review', name: 'Codex Auto Review' },
      { id: 'gpt-5.3-codex-spark', name: 'GPT-5.3 Codex Spark' },
      { id: 'gpt-image-1', name: 'GPT Image 1' },
    ]),
    null
  );
  const fullQuota = {
    fetchedAt: new Date(now).toISOString(),
    windows: [
      { id: '5h', usedPercent: 0, resetAt: new Date(now + 5 * 3600_000).toISOString() },
      { id: '7d', usedPercent: 0, resetAt: new Date(now + 7 * 86400_000).toISOString() },
    ],
  };
  assert.equal(isCodexDoubleFullUnstarted({ status: 'active', schedulable: true }, fullQuota, now), true);
  assert.equal(isCodexDoubleFullUnstarted({ status: 'error', schedulable: true }, fullQuota, now), false);
  assert.equal(isCodexDoubleFullUnstarted({ status: 'active', schedulable: false }, fullQuota, now), false);
  // Stale Sub2API rateLimitUntil after an early/global quota reset must not block auto-weekly wakeup.
  assert.equal(
    isCodexDoubleFullUnstarted(
      { status: 'active', schedulable: true, rateLimitUntil: new Date(now + 2 * 86400_000).toISOString() },
      fullQuota,
      now
    ),
    true
  );
  // Explicit temporary pause or overload still blocks auto-weekly wakeup.
  assert.equal(
    isCodexDoubleFullUnstarted(
      { status: 'active', schedulable: true, pausedUntil: new Date(now + 3600_000).toISOString() },
      fullQuota,
      now
    ),
    false
  );
  assert.equal(
    isCodexDoubleFullUnstarted(
      { status: 'active', schedulable: true, overloadUntil: new Date(now + 3600_000).toISOString() },
      fullQuota,
      now
    ),
    false
  );
  assert.equal(
    isCodexDoubleFullUnstarted(
      { status: 'active', schedulable: true },
      { ...fullQuota, windows: [{ id: '5h', usedPercent: 0 }, { id: '7d', usedPercent: 12 }] },
      now
    ),
    false
  );

  // 2. Manual wakeup + auto-weekly sampling against mock Sub2API SSE /test endpoint.
  const ok = (data) => Response.json({ code: 0, data });
  const testCalls = [];
  const quotasById = {
    '1': {
      fetched_at: Math.floor(now / 1000),
      rate_limit: {
        primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: Math.floor((now + 5 * 3600_000) / 1000) },
        secondary_window: { used_percent: 0, limit_window_seconds: 604800, reset_at: Math.floor((now + 7 * 86400_000) / 1000) },
      },
    },
    '2': {
      fetched_at: Math.floor(now / 1000),
      rate_limit: {
        primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: Math.floor((now + 5 * 3600_000) / 1000) },
        secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: Math.floor((now + 5 * 86400_000) / 1000) },
      },
    },
    '3': {
      fetched_at: Math.floor(now / 1000),
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: Math.floor((now + 3 * 3600_000) / 1000) },
        secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor((now + 5 * 86400_000) / 1000) },
      },
    },
    '4': {
      fetched_at: Math.floor(now / 1000),
      rate_limit: {
        primary_window: { used_percent: 10, limit_window_seconds: 18000, reset_at: Math.floor((now + 3 * 3600_000) / 1000) },
        secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor((now + 5 * 86400_000) / 1000) },
      },
    },
  };

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/accounts')) {
      return ok({
        items: [
          { id: 1, name: 'DoubleFull', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'df@example.com' } },
          { id: 2, name: 'PartiallyUsed', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'used@example.com' } },
          { id: 3, name: 'ErrAccount', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'err-codex@example.com' } },
          { id: 4, name: 'EofAccount', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'eof-codex@example.com' } },
        ],
        pages: 1,
      });
    }
    const idMatch = pathname.match(/\/accounts\/(\d+)/);
    const id = idMatch?.[1];
    if (pathname.endsWith('/quota')) return ok(quotasById[id]);
    if (pathname.endsWith('/models')) {
      return ok([
        { id: 'gpt-5-codex-max', display_name: 'Codex Max' },
        { id: 'gpt-5.1-codex-mini', display_name: 'Codex Mini' },
      ]);
    }
    if (pathname.endsWith('/today-stats')) return ok({ requests: 0, tokens: 0, upstream_errors: 0, standard_cost: 0 });
    if (pathname.endsWith('/test')) {
      const sent = init.body ? JSON.parse(init.body) : {};
      testCalls.push({ id, modelId: sent.model_id });
      if (id === '1') {
        quotasById['1'].rate_limit.primary_window.used_percent = 1;
        quotasById['1'].rate_limit.secondary_window.used_percent = 1;
      }
      if (id === '3') {
        return new Response('data: {"type":"error","error":"upstream rate limited"}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (id === '4') {
        return new Response('data: {"type":"content","content":"SECRET_CODEX_REPLY"}\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(
        'event: test_start\ndata: {"type":"test_start"}\n\ndata: {"type":"content","content":"SECRET_CODEX_REPLY"}\n\ndata: {"type":"test_complete","success":true}\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    }
    throw new Error(`Unexpected fixture route ${pathname}`);
  });

  // Start sampling: auto-weekly should fire ONCE ONLY for double-full account #1.
  const stopSampling = startCodexQuotaSampling();
  try {
    for (let i = 0; i < 40 && testCalls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(testCalls.length, 1);
    assert.equal(testCalls[0].id, '1');
    assert.equal(testCalls[0].modelId, 'gpt-5.1-codex-mini');
  } finally {
    stopSampling();
  }

  const stateJsonAfterAuto = await readFile(codexWakeupFile, 'utf8');
  assert.equal(stateJsonAfterAuto.includes('SECRET_CODEX_REPLY'), false);
  assert.equal((await stat(codexWakeupFile)).mode & 0o777, 0o600);
  const usage1 = await getCodexUsage({ accountId: '1', detail: true });
  assert.equal(usage1.wakeup?.lastTrigger, 'auto-weekly');
  assert.equal(usage1.wakeup?.lastStatus, 'ok');
  assert.equal(usage1.wakeupConfig?.enabled, true);

  // Manual wakeup succeeds on account #2, strips SECRET_CODEX_REPLY, and enforces cooldown.
  const manualOk = await wakeupCodexAccount({ accountId: '2', trigger: 'manual' });
  assert.equal(manualOk.succeeded, true);
  assert.equal(manualOk.modelLabel, 'gpt-5.1-codex-mini');
  assert.equal(JSON.stringify(manualOk).includes('SECRET_CODEX_REPLY'), false);

  const manualCooldown = await wakeupCodexAccount({ accountId: '2', trigger: 'manual' });
  assert.equal(manualCooldown.skipped, true);
  assert.ok(manualCooldown.cooldownRemainingSec > 0);
  assert.equal(testCalls.filter((c) => c.id === '2').length, 1);

  // SSE error & premature EOF fail safely without leaking reply text.
  const errRes = await wakeupCodexAccount({ accountId: '3', trigger: 'manual' });
  assert.equal(errRes.succeeded, false);
  assert.match(errRes.error, /upstream rate limited/);
  assert.equal(errRes.wakeup.lastStatus, 'error');

  const eofRes = await wakeupCodexAccount({ accountId: '4', trigger: 'manual' });
  assert.equal(eofRes.succeeded, false);
  assert.match(eofRes.error, /中断/);
  assert.equal(JSON.stringify(eofRes).includes('SECRET_CODEX_REPLY'), false);
  assert.equal((await readFile(codexWakeupFile, 'utf8')).includes('SECRET_CODEX_REPLY'), false);

  assert.deepEqual(updateCodexWakeupConfig({ enabled: false }), {
    ok: true,
    wakeupConfig: { enabled: false },
  });

  // 3. UI rendering for Codex admin wakeup buttons, status strip, and Detail auto-weekly switch.
  const accounts = [{ id: '1', name: 'TestCodex', status: 'active' }];
  const adminHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: true,
    data: {
      accounts,
      fetchedAt: new Date(now).toISOString(),
      windows: fullQuota.windows,
      wakeup: usage1.wakeup,
      wakeupConfig: { enabled: true },
    },
  }, { detail: true });
  // After a successful wakeup, the button flips immediately to 触发请求 instead of staying on 激活计时.
  assert.match(adminHtml, /data-action="codex-wakeup"[^>]*>触发请求</);
  assert.match(adminHtml, /agy-wakeup-status is-ok/);
  assert.match(adminHtml, /agy-codex-auto-weekly-toggle/);

  const unstartedAdminHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: true,
    data: {
      accounts,
      fetchedAt: new Date(now).toISOString(),
      windows: fullQuota.windows,
      wakeupConfig: { enabled: true },
    },
  }, { detail: true });
  assert.match(unstartedAdminHtml, /data-action="codex-wakeup"[^>]*>激活计时/);

  const nonAdminHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: false,
    data: { accounts, fetchedAt: new Date(now).toISOString(), windows: fullQuota.windows },
  }, { detail: true });
  assert.doesNotMatch(nonAdminHtml, /data-action="codex-wakeup"/);
  assert.doesNotMatch(nonAdminHtml, /agy-codex-auto-weekly-toggle/);
});

test('codex wakeup distinguishes 403 scoped-key denial and 401 invalid credentials on /test', async (t) => {
  await writeFile(join(scratch, 'sub2api-codex.key'), 'fixture');
  const codexWakeupFile = join(scratch, 'codex-wakeup-state.json');
  const ok = (data) => Response.json({ code: 0, data });

  t.mock.method(globalThis, 'fetch', async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/accounts')) {
      return ok({
        items: [
          { id: 10, name: 'ScopedKeyAccount', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'forbidden-codex@example.com' } },
          { id: 11, name: 'InvalidKeyAccount', platform: 'openai', type: 'oauth', status: 'active', schedulable: true, extra: { email: 'unauth-codex@example.com' } },
        ],
        pages: 1,
      });
    }
    if (pathname.endsWith('/models')) {
      return ok([
        { id: 'codex-auto-review', display_name: 'Codex Auto Review' },
        { id: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini' },
      ]);
    }
    if (pathname.endsWith('/accounts/10/test')) {
      return Response.json(
        { code: 'FORBIDDEN', message: '管理密钥未获此操作权限', data: 'SECRET_REPLY_SHOULD_NOT_LEAK' },
        { status: 403 }
      );
    }
    if (pathname.endsWith('/accounts/11/test')) {
      return Response.json(
        { code: 'INVALID_ADMIN_KEY', message: 'Invalid admin API key' },
        { status: 401 }
      );
    }
    throw new Error(`Unexpected fixture route ${pathname}`);
  });

  const { wakeupCodexAccount } = await import('../lib/codex-usage.mjs?authDiagTest');

  const res403 = await wakeupCodexAccount({ accountId: '10', trigger: 'manual' });
  assert.equal(res403.succeeded, false);
  assert.match(res403.error, /Full Access/);
  assert.match(res403.error, /管理密钥未获此操作权限/);
  assert.equal(res403.wakeup?.lastModel, 'gpt-5.4-mini');
  assert.equal(res403.wakeup?.lastStatus, 'error');
  assert.equal(JSON.stringify(res403).includes('SECRET_REPLY_SHOULD_NOT_LEAK'), false);

  const res401 = await wakeupCodexAccount({ accountId: '11', trigger: 'manual' });
  assert.equal(res401.succeeded, false);
  assert.match(res401.error, /凭据未通过认证/);
  assert.match(res401.error, /Invalid admin API key/);
  assert.doesNotMatch(res401.error, /Full Access/);
  assert.equal(res401.wakeup?.lastStatus, 'error');

  const stateJson = await readFile(codexWakeupFile, 'utf8');
  assert.equal(stateJson.includes('SECRET_REPLY_SHOULD_NOT_LEAK'), false);
});

test('codex background sampler pre-caches quota and today stats for 5m and account switching avoids redundant requests', async (t) => {
  await writeFile(join(scratch, 'sub2api-codex.key'), 'fixture');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = { accounts: 0, quota: {}, today: {} };
  const ok = (data) => Response.json({ code: 0, data });

  t.mock.method(globalThis, 'fetch', async (url) => {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/accounts')) {
      calls.accounts++;
      return ok({
        items: [
          { id: 1, platform: 'openai', type: 'oauth', name: 'A1', status: 'active' },
          { id: 2, platform: 'openai', type: 'oauth', name: 'A2', status: 'active' },
        ],
        pages: 1,
      });
    }
    const match = pathname.match(/\/accounts\/(\d+)\/(quota|today-stats)$/);
    if (match) {
      const [, id, kind] = match;
      if (kind === 'quota') {
        calls.quota[id] = (calls.quota[id] || 0) + 1;
        return ok({
          fetched_at: Math.floor(now / 1000),
          rate_limit: {
            primary_window: { used_percent: id === '1' ? 10 : 40, limit_window_seconds: 18000, reset_at: Math.floor((now + 3600_000) / 1000) },
          },
        });
      }
      calls.today[id] = (calls.today[id] || 0) + 1;
      return ok({ requests: id === '1' ? 5 : 9, tokens: 100, standard_cost: 0.1, upstream_errors: 0 });
    }
    throw new Error(`Unexpected fixture route ${pathname}`);
  });

  const { getCodexUsage, startCodexQuotaSampling } = await import('../lib/codex-usage.mjs?switchCacheTest');
  const stop = startCodexQuotaSampling();
  try {
    // Wait for initial background sample of both accounts' quota + today-stats.
    for (let i = 0; i < 40; i++) {
      if (calls.today['1'] >= 1 && calls.today['2'] >= 1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.deepEqual(calls, {
      accounts: 1,
      quota: { '1': 1, '2': 1 },
      today: { '1': 1, '2': 1 },
    });

    // Switching between accounts 2 minutes later reuses the 5-minute background cache (zero upstream calls).
    now += 2 * 60_000;
    const u1 = await getCodexUsage({ accountId: '1' });
    const u2 = await getCodexUsage({ accountId: '2' });
    assert.equal(u1.windows[0].usedPercent, 10);
    assert.equal(u1.today.requests, 5);
    assert.equal(u2.windows[0].usedPercent, 40);
    assert.equal(u2.today.requests, 9);
    assert.deepEqual(calls, {
      accounts: 1,
      quota: { '1': 1, '2': 1 },
      today: { '1': 1, '2': 1 },
    });

    // Frontend selection reuses fresh cache with zero refetch and zero loading flash.
    const cache = new Map([
      ['2', { data: u2, error: null, fetchedMs: now - 10_000, detail: false }],
    ]);
    const session = { accountId: '1', data: u1, cache, accounts: u1.accounts };
    const hit = resolveCodexSelection(session, '2', { detail: false, now, maxAgeMs: 60_000 });
    assert.equal(hit.shouldFetch, false);
    assert.equal(hit.showLoading, false);
    assert.equal(hit.nextSession.data, u2);

    // Stale cache shows previous payload while refreshing silently without blanking.
    const stale = resolveCodexSelection(session, '2', { detail: false, now: now + 90_000, maxAgeMs: 60_000 });
    assert.equal(stale.shouldFetch, true);
    assert.equal(stale.showLoading, false);
    assert.equal(stale.nextSession.data, u2);

    // Overview-only cache entering detail triggers silent detail fetch without flashing empty.
    const upgradeDetail = resolveCodexSelection(session, '2', { detail: true, now, maxAgeMs: 60_000 });
    assert.equal(upgradeDetail.shouldFetch, true);
    assert.equal(upgradeDetail.showLoading, true);
    assert.equal(upgradeDetail.nextSession.data, null);

    // Explicit manual refresh still hits upstream.
    await getCodexUsage({ accountId: '2', force: true });
    assert.equal(calls.accounts, 2);
    assert.equal(calls.quota['2'], 2);
    assert.equal(calls.today['2'], 2);
  } finally {
    stop();
  }
});

test('codex window pending check immediately reflects a successful wakeup instead of staying in the 2-minute blind zone', async () => {
  const { isCodexWindowResetPending, isCodexDoubleFullUnstarted } = await import('../lib/codex-usage.mjs?wakePendingTest');
  const wakeMs = Date.now() - 2_000;
  const fetchedAt = new Date(wakeMs + 2_000).toISOString();
  const wakeIso = new Date(wakeMs).toISOString();
  const w5h = { id: '5h', usedPercent: 0, resetAt: new Date(wakeMs + 5 * 3600_000 - 1_000).toISOString() };
  const w7d = { id: '7d', usedPercent: 0, resetAt: new Date(wakeMs + 7 * 86400_000 - 1_000).toISOString() };
  const wakeupOk = { lastStatus: 'ok', lastTrigger: 'manual', lastAt: wakeIso };
  const wakeupErr = { lastStatus: 'error', lastTrigger: 'manual', lastAt: wakeIso };

  // Without a successful wakeup, 4h59m59s is treated as an unstarted sliding placeholder.
  assert.equal(isCodexWindowResetPending(w5h, fetchedAt, wakeMs + 2_000, null), true);
  assert.equal(isCodexWindowResetPending(w5h, fetchedAt, wakeMs + 2_000, wakeupErr), true);
  // Immediately after a successful wakeup, both backend and frontend recognize the timer as active.
  assert.equal(isCodexWindowResetPending(w5h, fetchedAt, wakeMs + 2_000, wakeupOk), false);
  assert.equal(isCodexWindowResetPending(w7d, fetchedAt, wakeMs + 2_000, wakeupOk), false);
  assert.equal(
    isCodexDoubleFullUnstarted(
      { status: 'active', schedulable: true },
      { fetchedAt, windows: [w5h, w7d] },
      wakeMs + 2_000,
      wakeupOk
    ),
    false
  );

  const accounts = [{ id: '1', name: 'Test account', status: 'active', schedulable: true }];
  const activeHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: true,
    data: { accounts, fetchedAt, windows: [w5h, w7d], wakeup: wakeupOk },
  }, { detail: false });
  assert.doesNotMatch(activeHtml, /满额待用 · 尚未开始计时/);
  assert.match(activeHtml, /data-action="codex-wakeup"[^>]*>触发请求</);

  const pendingHtml = renderCodexHtml({
    accountId: '1',
    accounts,
    admin: true,
    data: { accounts, fetchedAt, windows: [w5h, w7d], wakeup: wakeupErr },
  }, { detail: false });
  assert.match(pendingHtml, /满额待用 · 尚未开始计时/);
  assert.match(pendingHtml, /data-action="codex-wakeup"[^>]*>激活计时</);

  // If a later weekly reset shifts resetAt beyond wakeMs + fullWindow + 5s, it is correctly treated as pending again.
  const resetAfterWake = new Date(wakeMs + 4 * 60_000).toISOString();
  const newSliding5h = { id: '5h', usedPercent: 0, resetAt: new Date(wakeMs + 4 * 60_000 + 5 * 3600_000).toISOString() };
  assert.equal(isCodexWindowResetPending(newSliding5h, resetAfterWake, wakeMs + 4 * 60_000, wakeupOk), true);
});
