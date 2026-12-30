import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { buildStaticAssetManifest } from '../lib/core/asset-version.mjs';
import { fold, foldButton, segments, settingSwitch } from '../public/ui/controls.js';
import { transitionControls } from '../public/ui/control-motion.js';
import { createAgyController } from '../public/agy/controller.js';
import { renderCreditsAndModelsSection, renderChartSection } from '../public/agy/sections.js';
import { renderModalHtml } from '../public/agy/modal.js';
import { renderSub2ApiHtml } from '../public/sub2api/view.js';
import { renderGeminiHtml } from '../public/gemini/view.js';

const usage = { id: 'primary', isPrimary: true, authenticated: true, useG1Credits: false,
  activeModel: 'Orchestrator (Neon)', availableModels: [
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  ] };

test('all control assets are discoverable; tap, swipe and persistent settings have distinct contracts', () => {
  const { assets } = buildStaticAssetManifest(fileURLToPath(new URL('../public', import.meta.url)));
  for (const path of ['controls.css', 'controls.js', 'control-motion.js', 'renderer.js']) {
    assert.ok(assets.has(`/_agy/ui/${path}`));
  }
  const state = { selectedProfileId: usage.id, modelFilter: 'available', modelsExpanded: true,
    chartRange: '24h', chartWindow: '5h', expandedModelIds: new Set() };
  const html = renderCreditsAndModelsSection(state, usage) + renderChartSection(state, usage);
  for (const action of ['set-chart-range', 'set-chart-window', 'set-model-filter']) {
    assert.match(html, new RegExp(`data-control="seg:${action}"[^>]+data-swipe`));
  }
  for (const key of ['set-auto-weekly-pools', 'variants:orchestrator']) {
    assert.ok(html.includes(`data-control="seg:${key}"`));
    assert.doesNotMatch(html, new RegExp(`data-control="seg:${key}"[^>]+data-swipe`));
  }
  assert.match(html, /data-control="switch:agy-auto-weekly-toggle"/);
  assert.match(html, /data-control="fold:agy-model-orchestrator"/);
  const modal = renderModalHtml({ mode: 'create', phase: 'ready' }, null, { canAddProfile: true });
  assert.match(modal, /data-control="seg:modal-mode"/);
  assert.doesNotMatch(modal, /data-swipe/);
  const sub = renderSub2ApiHtml({ admin: true, accounts: [{ id: '1' }], accountId: '1',
    data: { supportsWakeup: true }, groups: [{ key: 'a' }, { key: 'b' }] }, { detail: true });
  for (const key of ['seg:select-sub2api-group', 'seg:sub2api-metric', 'switch:agy-sub2api-auto-weekly-toggle', 'fold:sub2api-model-list']) {
    assert.ok(sub.includes(`data-control="${key}"`));
  }
  const gemini = renderGeminiHtml({ accountId: 'acc_one', data: { ready: 1,
    accounts: [{ id: 'acc_one', label: 'one', models: [{ id: 'gemini-test' }], rows: [] }] } }, true);
  assert.match(gemini, /data-control="fold:gemini-model-list"/);
  assert.match(gemini, /data-control="fold:gemini-confirm-gemini-test"/);
  assert.doesNotMatch(gemini, /data-action="gemini-test"/);
});

test('controls escape untrusted labels, retain ARIA associations and never emit closed actions', () => {
  const raw = '<img src=x onerror="test">';
  const html = segments({ label: raw, action: 'set-model', selected: 'm1', options: [['m1', raw, raw], ['m2', 'alt']] });
  assert.doesNotMatch(html, /<img/);
  assert.equal(html.match(/aria-pressed="true"/g).length, 1);
  assert.equal(html.match(/class="agy-seg-plate"/g).length, 1);
  assert.match(foldButton({ target: 'd1', label: raw, expanded: false, action: 'toggle' }), /aria-expanded="false" aria-controls="d1"/);
  const closed = fold('d1', false, '<button>not live</button>');
  assert.match(closed, /inert aria-hidden="true"/);
  assert.doesNotMatch(closed, /not live/);
  const sw = settingSwitch({ id: 'weekly', checked: true, pending: false, label: raw, action: 'weekly' });
  assert.match(sw, /data-selected="false" aria-checked="true"/);
  assert.match(sw, /aria-busy="true" disabled/);
  assert.doesNotMatch(sw, /<img/);
});

test('switch animation runs on actual position changes only, including rollback, never on acknowledgement or reduced motion', () => {
  const frames = [];
  const part = { animate: f => frames.push(f) };
  const node = { dataset: { control: 'switch:test', selected: 'true' }, querySelector: () => part, animate() {} };
  let reduced = false;
  const root = { ownerDocument: { defaultView: { matchMedia: () => ({ matches: reduced }) } },
    querySelectorAll: selector => selector === '[data-control]' ? [node] : [] };
  const before = selected => new Map([['switch:test', { selected, node: {} }]]);
  transitionControls(root, new Map());
  transitionControls(root, before('true'));
  assert.equal(frames.length, 0);
  transitionControls(root, before('false'));
  assert.equal(frames.length, 2);
  assert.match(frames[0].at(-1).transform, /20px/);
  node.dataset.selected = 'false';
  transitionControls(root, before('true'));
  assert.equal(frames.length, 4);
  assert.equal(frames[2].at(-1).transform, frames[0][0].transform);
  reduced = true;
  transitionControls(root, before('true'));
  assert.equal(frames.length, 4);
});

test('AGY setting preview is account-scoped; duplicate writes, failure and logout leave no phantom success', async t => {
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const doc = globalThis.document;
  const auth = JSON.stringify({ token: 'fixture', record: { role: 'admin' } });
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
  const writes = [];
  const notices = [];
  t.mock.method(globalThis, 'fetch', (url, options) => {
    const deferred = Promise.withResolvers();
    writes.push({ ...deferred, signal: options.signal });
    return deferred.promise;
  });
  const ctrl = createAgyController({ render() {}, showNotice: msg => notices.push(msg), isDetailRoute: () => true });
  const save = () => ctrl.updateSettingsPatch({ useG1Credits: true });
  ctrl.state.currentData = usage;
  const first = save();
  await save();
  assert.equal(writes.length, 1);
  const preview = data => renderCreditsAndModelsSection(ctrl.state, data).match(/id="agy-g1-toggle"[^>]+/)[0];
  assert.match(preview(usage), /data-selected="true" aria-checked="false"/);
  assert.match(preview({ ...usage, id: 'other' }), /data-selected="false"/);
  writes[0].resolve(Response.json({ error: 'rejected' }, { status: 502 }));
  await first;
  assert.equal(ctrl.state.pendingSettings, null);
  assert.match(preview(usage), /data-selected="false"/);
  assert.match(notices[0], /保存设置失败/);
  const second = save();
  ctrl.clearOnUnauthorized();
  assert.ok(writes[1].signal.aborted);
  writes[1].resolve(Response.json({ ...usage, useG1Credits: true, profiles: [usage] }));
  await second;
  assert.equal(ctrl.state.currentData, null);
  assert.equal(notices.length, 1);
});
