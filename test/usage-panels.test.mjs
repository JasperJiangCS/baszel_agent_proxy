import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketFraction, extractLivePctMap } from '../public/api.js';
import { renderOverviewHtml } from '../public/agy/view.js';
import { renderSub2ApiHtml } from '../public/sub2api/view.js';
import { renderGeminiHtml } from '../public/gemini/view.js';
import { accountRail, panels, quotaMeter, usagePanel } from '../public/ui/panel.js';
import { attachAccountGestures, swipeStep } from '../public/ui/interactions.js';
import { watchEntrances } from '../public/ui/motion.js';
import { readSelection, saveSelection } from '../public/ui/selection.js';
import { buildStaticAssetManifest } from '../lib/core/asset-version.mjs';
import { fileURLToPath } from 'node:url';

const sample = { id: 'x', label: 'Example', name: 'Example', status: 'ready', isPrimary: true,
  groups: [{ name: 'Gemini', buckets: [{ window: 'weekly', remaining_fraction: 0.8 }] }],
  rows: [{ kind: 'weekly', label: '每周额度', percent: 20, used: true }], models: [] };
const adminUrl = 'https://example.invalid/admin/';
const data = { accounts: [sample], windows: [{ label: '每周额度', usedPercent: 20 }], ready: 1, adminUrl };
const session = { data, accounts: data.accounts, accountId: sample.id, admin: true };

test('all three overview adapters render the same card, rail, quota, refresh, glance and detail contract', () => {
  const html = {
    agy: renderOverviewHtml({ profiles: [sample], currentData: sample }),
    sub2api: renderSub2ApiHtml(session), gemini: renderGeminiHtml(session),
  };
  for (const [name, p] of Object.entries(panels)) {
    const card = html[name];
    for (const part of [`data-usage-panel="${name}"`, `data-rail="${name}"`, `href="/${p.hash}"`,
      `data-action="${p.refresh}"`, `data-action="${p.select}"`, 'agy-glance-grid', 'agy-pool-head',
      'agy-account-content', 'agy-bucket-pct', 'role="meter"', 'aria-pressed="true"']) {
      assert.ok(card.includes(part), `${name}: missing ${part}`);
    }
    assert.doesNotMatch(card, /target="_blank"|undefined/);
    assert.ok(card.includes(name === 'gemini' ? '已用 20%' : '剩余 80.0%'));
  }
  const assets = buildStaticAssetManifest(fileURLToPath(new URL('../public', import.meta.url))).assets;
  for (const file of ['panel.css', 'panel.js', 'selection.js', 'interactions.js', 'motion.js', 'gateway-version.js']) {
    assert.ok(assets.has('/_agy/ui/' + file));
  }
});

test('one HTTPS console link only in gateway detail, even with scheduling errors and a pending reset', () => {
  const sub = renderSub2ApiHtml({ ...session, accounts: [{ ...sample, status: 'error' }],
    data: { ...data, supportsReset: true, resetPending: true, resetPendingReason: 'unknown' } }, { detail: true });
  for (const html of [sub, renderGeminiHtml(session, true)]) {
    assert.equal(html.split(`href="${adminUrl}"`).length, 2);
    assert.match(html, /agy-detail-topbar[\s\S]+rel="noopener noreferrer">控制台/);
    assert.equal(html.match(/target="_blank"/g)?.length, 1);
  }
  for (const url of ['javascript:x', 'http://plain.invalid', 'https://127.0.0.1', 'https://me:pw@example.invalid/']) {
    assert.doesNotMatch(usagePanel('gemini', { detail: true, adminUrl: url }), /target="_blank"/);
  }
});

test('unknown quota does not announce zero; rail escapes labels and falls back when a saved account disappears', () => {
  assert.equal(bucketFraction({ remaining_fraction: null }), null);
  assert.equal(bucketFraction({ remaining_fraction: '0' }), 0);
  assert.deepEqual(extractLivePctMap([{ buckets: [{ remaining_fraction: null }] }]), {});
  assert.doesNotMatch(quotaMeter({ label: 'missing', percent: null, timing: '' }), /role="meter"|aria-valuenow/);
  const items = ['1', '2', '3'].map(id => ({ id, label: '<img>' }));
  const html = accountRail('gemini', 'deleted', items);
  assert.equal(html.match(/aria-pressed="true"/g)?.length, 1);
  assert.match(html, /aria-pressed="true"[^>]+data-value="1"/);
  assert.match(html, /is-scrollable/);
  assert.doesNotMatch(html, /<img>/);
  assert.doesNotThrow(() => saveSelection('not-available', '2'));
  assert.equal(readSelection('not-available', '1'), '1');
});

test('swipe threshold, edge navigation, vertical scroll, multitouch and cleanup all protect account actions', () => {
  assert.deepEqual([swipeStep(-50, 2), swipeStep(70, 1), swipeStep(20, 1), swipeStep(55, 45)], [1, -1, 0, 0]);
  const host = new EventTarget();
  host.ownerDocument = { defaultView: { innerWidth: 390 } };
  let clicks = 0;
  const rail = { isConnected: true, children: [1, 2],
    querySelector: () => ({ nextElementSibling: { click: () => { clicks++; } } }) };
  host.closest = selector => selector === '.agy-account-content' ? host :
    selector === '[data-usage-panel]' ? { querySelector: () => rail } : null;
  const controller = new AbortController();
  attachAccountGestures(host, controller.signal);
  function pointer(type, x, y = 200, primary = true) {
    host.dispatchEvent(Object.assign(new Event('pointer' + type), {
      pointerType: 'touch', isPrimary: primary, pointerId: 1, clientX: x, clientY: y,
    }));
  }
  pointer('down', 200); pointer('up', 80);
  pointer('down', 380); pointer('up', 200);
  pointer('down', 200); pointer('up', 90, 460);
  pointer('down', 200); pointer('cancel', 100); pointer('up', 80);
  pointer('down', 200); pointer('down', 160, 200, false); pointer('up', 80);
  pointer('down', 200); pointer('up', 310);
  controller.abort();
  pointer('down', 200); pointer('up', 80);
  assert.equal(clicks, 1);
});

test('meter colors convey availability without overriding chart series or treating unknown data as zero', () => {
  const render = (percent, meaning, muted = false) => quotaMeter({
    label: '额度', timing: '', percent, meaning, muted,
  });
  assert.match(render(80, 'remaining'), /data-tone="good"/);
  assert.match(render(80, 'used'), /data-tone="warn"/);
  assert.match(render(96, 'used'), /data-tone="danger"/);
  for (const html of [render(null, 'used'), render(96, 'raw'), render(96, 'used', true)]) {
    assert.match(html, /data-tone="neutral"/);
  }
});

test('phone: horizontal drag follows touch before release, short drag springs back, abort cleans pending animation', () => {
  const host = new EventTarget();
  let pending;
  let clicks = 0;
  const view = {
    innerWidth: 430,
    requestAnimationFrame(fn) { pending = fn; return 1; },
    cancelAnimationFrame() { pending = null; },
  };
  const frames = [];
  host.ownerDocument = { defaultView: view };
  const content = {
    ownerDocument: host.ownerDocument,
    style: { removeProperty(k) { delete this[k]; } },
    parentElement: { dataset: {}, removeAttribute() { delete this.dataset.drag; } },
    animate(keyframes) { frames.push(keyframes); },
  };
  const rail = { isConnected: true, children: [1, 2],
    querySelector: () => ({ nextElementSibling: { click: () => { clicks++; } } }) };
  host.closest = selector => selector === '.agy-account-content' ? content :
    selector === '[data-usage-panel]' ? { querySelector: () => rail } : null;
  const ctrl = new AbortController();
  attachAccountGestures(host, ctrl.signal);
  function fire(type, x, y = 100) {
    host.dispatchEvent(Object.assign(new Event(`pointer${type}`), {
      pointerType: 'touch', isPrimary: true, pointerId: 8, clientX: x, clientY: y,
    }));
  }
  fire('down', 215); fire('move', 190); pending();
  assert.match(content.style.transform, /translate3d\(-20\.5px/);
  assert.equal(content.parentElement.dataset.drag, 'next');
  assert.equal(clicks, 0);
  fire('up', 190);
  assert.equal(frames.length, 1);
  assert.equal(content.style.transform, undefined);
  assert.equal(content.parentElement.dataset.drag, undefined);
  fire('down', 215); fire('move', 200, 150); fire('up', 120, 150);
  assert.equal(clicks, 0, 'vertical scroll locks out switching even after a direction change');
  view.matchMedia = () => ({ matches: true });
  fire('down', 215); fire('move', 115); fire('up', 115);
  assert.equal(clicks, 1);
  assert.equal(frames.length, 1, 'reduced motion keeps selection but not the animation');
  view.matchMedia = () => ({ matches: false });
  fire('down', 215); fire('move', 190); ctrl.abort();
  assert.equal(pending, null);
  assert.equal(content.style.transform, undefined);
});

test('offscreen cards animate once when visible, not on polls; unmount releases observer', () => {
  let notify;
  let disconnected = false;
  let animations = 0;
  class Observer {
    constructor(cb) { notify = cb; }
    observe() {}
    unobserve() {}
    disconnect() { disconnected = true; }
  }
  const bar = { animate() { animations++; } };
  const grid = { closest: () => panel, querySelector: () => bar, querySelectorAll: () => [bar] };
  const panel = { dataset: { usagePanel: 'gemini' }, querySelector: () => grid };
  const host = { ownerDocument: { defaultView: { IntersectionObserver: Observer } },
    querySelectorAll: () => [panel], contains: () => true };
  const ctrl = new AbortController();
  const observe = watchEntrances(host, ctrl.signal);
  observe(); notify([{ target: grid, isIntersecting: false }]);
  assert.equal(animations, 0);
  notify([{ target: grid, isIntersecting: true }]);
  observe(); notify([{ target: grid, isIntersecting: true }]);
  assert.equal(animations, 1);
  ctrl.abort();
  assert.equal(disconnected, true);
});

test('gateway releases appear once beside both titles, console links only in detail', () => {
  for (const detail of [false, true]) {
    const sub = renderSub2ApiHtml({ ...session, gateway: { version: '0.2.33' } }, { detail });
    const gemini = renderGeminiHtml({ ...session, gateway: { version: '1.22.0' } }, detail);
    for (const [card, version] of [[sub, '0.2.33'], [gemini, '1.22.0']]) {
      assert.equal(card.match(/class="agy-gateway-version"/g)?.length, 1);
      assert.ok(card.includes(`>v${version}</small></h2>`));
      assert.equal(card.match(/>控制台 ↗/g)?.length ?? 0, detail ? 1 : 0);
    }
    assert.doesNotMatch(renderSub2ApiHtml({ ...session, admin: false, gateway: { version: '1.2.3' } },
      { detail }), /agy-gateway-version/);
    assert.doesNotMatch(renderGeminiHtml(session, detail), /agy-gateway-version/);
  }
});

test('the displayed precision drives meter width, ARIA, and boundary colors; missing does not mean empty', () => {
  const sub = renderSub2ApiHtml({ ...session, data: { ...data, windows: [{ id: '5h', usedPercent: 80 }] } });
  assert.match(sub, /data-tone="warn"[\s\S]+aria-valuenow="20" aria-valuetext="剩余 20.0%"[\s\S]+width:20%/);
  const gemini = renderGeminiHtml({ ...session, data: { accounts: [{ ...sample, observedAt: Date.now(),
    rows: [{ label: '当前窗口', kind: 'current', used: true, percent: 2.751 }] }] } });
  assert.match(gemini, /aria-valuenow="2.75" aria-valuetext="已用 2.75%"[\s\S]+width:2.75%/);
  for (const percent of [null, undefined, NaN, Infinity]) {
    const meter = quotaMeter({ label: 'unknown', percent, timing: '' });
    assert.doesNotMatch(meter, /role="meter"|aria-valuenow|class="agy-fill"/);
  }
});
