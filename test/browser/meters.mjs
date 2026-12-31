import { renderHostWithPreservedScroll } from '/_agy/ui/renderer.js';
import { accountRail, quotaGrid, quotaMeter, quotaPool, usagePanel } from '/_agy/ui/panel.js';

const host = document.getElementById('agy-usage-host');
function render(percent, id = 'a', timing = '', key = 'pool-5h') {
  const rail = accountRail('agy', id, ['a', 'b'].map(value => ({ id: value, label: value, value: String(percent) })));
  const body = quotaMeter({ label: '5h', key, percent, timing });
  const status = timing ? '<div class="agy-wakeup-status">checked</div>' : '';
  const quota = quotaGrid([quotaPool({ name: 'Pool', body: body + status })]);
  renderHostWithPreservedScroll(host, { html: usagePanel('agy', { rail, quota }) });
}

function check(ok, message) {
  if (!ok) throw new Error(message);
}
function width() {
  const track = host.querySelector('.agy-track');
  return 100 * track.firstElementChild.getBoundingClientRect().width / track.getBoundingClientRect().width;
}
function settled(expected) {
  const pct = width();
  check(Math.abs(pct - expected) < 0.1, `painted ${pct}%, expected ${expected}%`);
  check(Number(host.querySelector('[role="meter"]').getAttribute('aria-valuenow')) === expected, 'ARIA mismatch');
}

// Advance actual browser transitions deterministically. Checking only markup
// misses an animation stuck at time zero on an inert template's timeline.
function transition() {
  const fill = host.querySelector('.agy-fill');
  const animation = fill.getAnimations().find(a => a.transitionProperty === 'width');
  check(animation?.timeline === document.timeline, 'no live width transition');
  return animation;
}

try {
  render(88);
  settled(88);
  const rail = host.querySelector('[data-rail]');
  render(34);
  check(host.querySelector('.agy-bucket-pct').textContent.includes('34.0%'), 'text did not update');
  const first = transition();
  first.currentTime = 180;
  const middle = width();
  check(middle > 34 && middle < 88, `no intermediate width: ${middle}`);
  render(34, 'a', 'clock tick');
  check(transition() === first && host.contains(rail), 'clock tick or reading replaced a live node');
  render(75);
  check(Math.abs(width() - middle) < 0.1, 'interrupted transition jumped');
  transition().finish();
  settled(75);
  for (const pct of [0, 100, 12.5]) {
    render(pct);
    transition().finish();
    settled(pct);
  }
  render(94, 'b');
  settled(94);
  render(5, 'b', '', 'other-pool-5h');
  settled(5);
  render(null, 'b');
  check(!host.querySelector('.agy-fill, [role="meter"]'), 'unknown retained a reading');
  render(56, 'b');
  settled(56);
  document.body.textContent = 'METERS_OK';
} catch (err) {
  document.body.textContent = `METERS_FAILED: ${err.message}`;
}
