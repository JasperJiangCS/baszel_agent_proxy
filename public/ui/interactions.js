import { motionEnabled, slideAccount, slidePage, snapBack, translate } from './motion.js';

// Let the browser own vertical scrolling, pinch zoom and horizontal tab-strip
// scrolling. Only a decisive horizontal swipe across the quota area switches.
export function swipeStep(dx, dy) {
  if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.6) return 0;
  return dx < 0 ? 1 : -1;
}

function adjacent(rail, step) {
  const active = rail.querySelector('.is-active');
  return step > 0 ? active?.nextElementSibling : active?.previousElementSibling;
}

export function attachAccountGestures(host, signal) {
  let start = null;
  const passive = { passive: true, signal };
  const view = host.ownerDocument?.defaultView;
  function cancel() {
    if (!start) return;
    const current = start;
    start = null;
    if (current.frame != null) view.cancelAnimationFrame(current.frame);
    snapBack(current.content, signal.aborted ? 0 : current.offset);
  }
  signal.addEventListener('abort', cancel, { once: true });
  host.addEventListener('pointerdown', e => {
    cancel();
    if (!e.isPrimary || e.pointerType !== 'touch' || e.clientX < 24 || e.clientX > view.innerWidth - 24) return;
    const content = e.target.closest('.agy-account-content');
    if (!content || e.target.closest('a,button,input,select,textarea')) return;
    const rail = e.target.closest('[data-usage-panel]')?.querySelector('[data-rail]');
    if (!rail || rail.children.length < 2) return;
    start = { rail, content, id: e.pointerId, x: e.clientX, y: e.clientY, locked: false,
      animate: motionEnabled(host), frame: null, offset: 0 };
  }, passive);
  host.addEventListener('pointermove', e => {
    const drag = start;
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.locked) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.35) return cancel();
      drag.locked = true;
    }
    if (!drag.animate) return;
    const hasNext = adjacent(drag.rail, dx < 0 ? 1 : -1);
    drag.offset = hasNext ? Math.sign(dx) * Math.min(160, Math.abs(dx) * 0.82) : Math.sign(dx) * Math.sqrt(Math.abs(dx)) * 2;
    if (drag.frame != null) return;
    drag.frame = view.requestAnimationFrame(() => {
      drag.frame = null;
      if (!drag.rail.isConnected || !drag.content.parentElement) return cancel();
      drag.content.style.transform = translate(drag.offset);
      drag.content.parentElement.dataset.drag = drag.offset < 0 ? 'next' : 'previous';
    });
  }, passive);
  host.addEventListener('pointercancel', cancel, passive);
  host.addEventListener('pointerup', e => {
    const from = start;
    if (!from || from.id !== e.pointerId) return;
    const step = swipeStep(e.clientX - from.x, e.clientY - from.y);
    const next = step && from.rail.isConnected ? adjacent(from.rail, step) : null;
    // Selection is synchronous; if the provider refused a busy switch, spring
    // the old account back instead of leaving it displaced.
    if (next && !next.disabled) next.click();
    if (!from.rail.isConnected) from.offset = 0;
    cancel();
  }, passive);
  host.addEventListener('keydown', e => {
    const tab = e.target.closest('[data-rail] .agy-profile-tab');
    if (!tab || e.altKey || e.ctrlKey || e.metaKey) return;
    const next = { ArrowRight: tab.nextElementSibling, ArrowLeft: tab.previousElementSibling,
      Home: tab.parentElement.firstElementChild, End: tab.parentElement.lastElementChild }[e.key];
    if (!next?.click) return;
    e.preventDefault();
    next.focus({ preventScroll: true });
    next.click();
  }, { signal });
}

function activeTab(rail) {
  return rail.querySelector('.agy-profile-tab.is-active');
}

export function captureRails(host) {
  const saved = new Map();
  for (const rail of host.querySelectorAll?.('[data-rail]') ?? []) {
    const tab = activeTab(rail);
    saved.set(rail.dataset.rail, { left: rail.scrollLeft, id: tab?.dataset.value,
      index: Array.from(rail.children).indexOf(tab), rail });
  }
  return saved;
}

// Horizontal coordinates only: scrollIntoView would also yank the entire
// Beszel page down to a card when its initial data arrives asynchronously.
function reveal(rail, tab, smooth) {
  if (rail.scrollWidth <= rail.clientWidth) return;
  const bounds = rail.getBoundingClientRect();
  const target = tab.getBoundingClientRect();
  const delta = target.left < bounds.left ? target.left - bounds.left - 5 :
    target.right > bounds.right ? target.right - bounds.right + 5 : 0;
  if (delta) rail.scrollTo({ left: rail.scrollLeft + delta, behavior: smooth ? 'smooth' : 'instant' });
}

export function restoreRails(host, saved, routeChanged) {
  const animate = motionEnabled(host);
  let changed = false;
  for (const rail of host.querySelectorAll?.('[data-rail]') ?? []) {
    const before = saved.get(rail.dataset.rail);
    if (before?.rail === rail) continue;
    const tab = activeTab(rail);
    if (!tab) continue;
    if (before) rail.scrollLeft = before.left;
    if (before?.id === tab.dataset.value && !routeChanged) continue;
    const switched = before && !routeChanged && before.id !== tab.dataset.value;
    reveal(rail, tab, animate && switched);
    if (switched) changed = true;
    if (animate && switched) slideAccount(rail, tab, before.index);
  }
  if (routeChanged && animate) slidePage(host);
  return changed;
}
