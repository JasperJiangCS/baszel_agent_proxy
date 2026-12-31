import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgyController } from '../public/agy/controller.js';
import { renderDetailHtml } from '../public/agy/view.js';
import { createSub2ApiController } from '../public/sub2api/controller.js';
import { pendingWakeup, resolveSub2ApiSelection } from '../public/sub2api/store.js';

// Local responses only: no writes to a real gateway or browser profile.
function fixture(t, role = 'admin') {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const doc = globalThis.document;
  const auth = JSON.stringify({ token: 'fixture', record: { role } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key === 'pocketbase_auth' ? auth : null,
  } });
  globalThis.document = { getElementById: () => null };
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
    if (doc) globalThis.document = doc;
    else delete globalThis.document;
  });
  const calls = [];
  const notices = [];
  const handlers = { render() {}, showNotice: msg => notices.push(msg), isDetailRoute: () => false,
    isOverviewRoute: () => true, isSub2ApiDetailRoute: () => false };
  t.mock.method(globalThis, 'fetch', (url, opts) => {
    const { promise, resolve } = Promise.withResolvers();
    calls.push({ url, signal: opts.signal, reply: data => resolve(Response.json(data)) });
    return promise;
  });
  return { handlers, calls, notices };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
function snapshot(percent) {
  const usage = { id: 'primary', isPrimary: true, authenticated: true, status: 'ok', label: 'test',
    groups: [{ name: 'Gemini', buckets: [{ window: '5h', remaining_fraction: percent / 100 }] }] };
  return { profileId: 'primary', profiles: [usage], usage, history: {}, agents: null };
}

test('AGY: returning to cached detail uses the latest overview reading, not an old copy of usage', async t => {
  const { handlers, calls } = fixture(t);
  const ctrl = createAgyController(handlers);
  const detail = ctrl.fetchDetails();
  calls[0].reply(snapshot(88));
  await detail;
  const read = ctrl.fetchUsage();
  calls[1].reply(snapshot(34));
  await read;
  assert.equal(renderDetailHtml(ctrl.state).match(/aria-valuenow="([^"]+)"/)?.[1], '34');
});

test('AGY: a delayed overview cannot overwrite a more recent detail response', async t => {
  const { handlers, calls } = fixture(t);
  const ctrl = createAgyController(handlers);
  const first = ctrl.fetchUsage();
  const second = ctrl.fetchDetails();
  calls[1].reply(snapshot(34));
  await second;
  calls[0].reply(snapshot(88));
  await first;
  assert.equal(ctrl.state.currentData.groups[0].buckets[0].remaining_fraction, 0.34);
  assert.ok(calls[0].signal.aborted);
});

test('AGY: late manual refresh cannot restore a logged-out snapshot or a success notice', async t => {
  const { handlers, calls, notices } = fixture(t);
  const ctrl = createAgyController(handlers);
  ctrl.handleAction('refresh');
  ctrl.clearOnUnauthorized();
  calls[0].reply({ ...snapshot(88), coalesced: true });
  await tick();
  assert.equal(ctrl.state.currentData, null);
  assert.ok(calls[0].signal.aborted);
  assert.deepEqual(notices, []);
});

const accounts = [{ id: '1' }, { id: '2' }];
const account = id => ({ activeAccountId: id, accounts, windows: [] });

test('Sub2API: a pending wakeup belongs to its account, not to the new selection', async t => {
  const { handlers, calls } = fixture(t);
  const ctrl = createSub2ApiController(handlers);
  ctrl.syncToken('fixture');
  const read = ctrl.fetchUsage();
  calls.find(c => c.url.endsWith('/version')).reply({ version: '0.2.33' });
  calls.find(c => c.url.includes('/usage')).reply(account('1'));
  await read;
  ctrl.handleAction('sub2api-wakeup');
  ctrl.handleAction('select-sub2api-account', '2');
  calls.find(c => c.url.includes('account=2')).reply(account('2'));
  calls.find(c => c.url.endsWith('/wakeup')).reply({ succeeded: true });
  await tick();
  assert.equal(ctrl.getSession().accountId, '2');
  assert.equal(pendingWakeup(ctrl.getSession()), undefined);
  assert.equal(ctrl.getSession().cache.has('1'), false);
  assert.equal(calls.length, 4, 'do not force a refresh on the wrong account');
  ctrl.clearSession();
});

test('Sub2API: a newer weekly sample on the rail invalidates only the outdated selection cache', () => {
  const now = Date.now();
  const saved = { id: '1', weeklyFetchedAt: new Date(now - 20_000).toISOString() };
  const cache = new Map([['1', { data: account('1'), weeklyFetchedAt: saved.weeklyFetchedAt, fetchedMs: now - 5_000 }]]);
  const session = { accounts: [{ ...saved, weeklyFetchedAt: new Date(now).toISOString() }], cache };
  const selection = resolveSub2ApiSelection(session, '1', { now });
  assert.equal(selection.shouldFetch, true);
  assert.equal(selection.nextSession.data, null);
  assert.equal(resolveSub2ApiSelection({ accounts: [saved], cache }, '1', { now }).shouldFetch, false);
});

test('Sub2API: deferred version never blocks quota, refetches per account, or leaks across logins', async t => {
  const { handlers, calls } = fixture(t);
  let renders = 0;
  const ctrl = createSub2ApiController({ ...handlers, render: () => renders++ });
  ctrl.syncToken('fixture');
  const first = ctrl.fetchUsage();
  const version = calls.find(c => c.url === '/_agy/sub2api/version');
  calls.find(c => c.url.includes('/usage')).reply(account('1'));
  await first;
  assert.equal(ctrl.getSession().data.activeAccountId, '1');
  ctrl.handleAction('select-sub2api-account', '2');
  assert.equal(calls.length, 3);
  const before = renders;
  version.reply({ version: '1.2.3' });
  await tick();
  assert.equal(ctrl.getSession().gateway.version, '1.2.3');
  assert.equal(renders, before + 1, 'publish a late version while still on overview');
  ctrl.syncToken('another');
  assert.equal(ctrl.getSession().gateway.version, null);
  assert.ok(calls[2].signal.aborted);
  calls[2].reply(account('2'));
  await tick();
  assert.equal(ctrl.getSession().data, null);
  ctrl.clearSession();
});

test('AGY: update the detail meter immediately, without unlocking duplicate refreshes before history returns', async t => {
  const { handlers, calls } = fixture(t);
  const ctrl = createAgyController({ ...handlers, isDetailRoute: () => true });
  ctrl.handleAction('refresh');
  calls[0].reply(snapshot(30));
  await tick();
  assert.equal(ctrl.state.currentData.groups[0].buckets[0].remaining_fraction, 0.3);
  assert.match(calls[1].url, /^\/_agy\/details\?/);
  ctrl.handleAction('refresh');
  assert.equal(calls.length, 2);
  calls[1].reply(snapshot(30));
  await tick();
  assert.equal(ctrl.state.refreshingProfileIds.size, 0);
});

test('Sub2API: a non-admin overview never requests gateway metadata', async t => {
  const { calls, handlers } = fixture(t, 'user');
  const ctrl = createSub2ApiController(handlers);
  ctrl.syncToken('fixture');
  const read = ctrl.fetchUsage();
  assert.deepEqual(calls.map(c => c.url), ['/_agy/sub2api/usage']);
  calls[0].reply(account('1'));
  await read;
  assert.equal(ctrl.getSession().gateway, null);
  ctrl.clearSession();
});
