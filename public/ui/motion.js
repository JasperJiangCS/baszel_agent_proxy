// Only the account viewport and the active tab plate move. No animation on
// polling/clock ticks unless an actual quota reading changed.
export function motionEnabled(node) {
  return !node.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

const settle = { duration: 370, easing: 'cubic-bezier(.18,.85,.22,1.04)' };
export const translate = dx => `translate3d(${dx}px,0,0)`;

export function snapBack(content, dx) {
  if (!content?.style) return;
  content.style.removeProperty('transform');
  content.parentElement?.removeAttribute('data-drag');
  if (dx && motionEnabled(content)) {
    content.animate?.([{ transform: translate(dx) }, { transform: translate(0) }], settle);
  }
}

export function slideAccount(rail, tab, oldIndex) {
  const tabs = Array.from(rail.children);
  const direction = tabs.indexOf(tab) > oldIndex ? 1 : -1;
  const content = rail.closest('[data-usage-panel]')?.querySelector('.agy-account-content');
  content?.animate?.([
    { transform: `translate3d(${direction * 42}%,0,0)`, opacity: 0.35 },
    { transform: translate(0), opacity: 1 },
  ], settle);
  const old = tabs[oldIndex];
  if (old && old !== tab) {
    const distance = old.offsetLeft - tab.offsetLeft;
    tab.querySelector('.agy-tab-plate')?.animate?.([
      { transform: translate(distance) }, { transform: translate(0) },
    ], settle);
  }
}

export function slidePage(host) {
  const direction = host.classList?.contains('agy-mode-detail') ? 1 : -1;
  host.animate?.([{ transform: translate(direction * 58), opacity: 0.42 },
    { transform: translate(0), opacity: 1 }], { duration: 320, easing: 'cubic-bezier(.2,.8,.26,1)' });
}

export function animateReadings(old, next) {
  if (!motionEnabled(next)) return;
  const selector = '.agy-track[role="meter"]';
  const prior = old.querySelectorAll(selector);
  for (const [i, track] of next.querySelectorAll(selector).entries()) {
    const prev = prior[i];
    if (!prev || prev.getAttribute('aria-label') !== track.getAttribute('aria-label')) continue;
    const from = prev.getAttribute('aria-valuenow');
    const to = track.getAttribute('aria-valuenow');
    if (from !== to) track.firstElementChild?.animate?.([{ width: `${from}%` }, { width: `${to}%` }],
      { duration: 440, easing: 'ease-out' });
  }
}

// A card can be below the fold when the data arrives. Wait until the user
// actually sees its meters. Never hide content pending JS or an observer.
export function watchEntrances(host, signal) {
  const Observer = host.ownerDocument?.defaultView?.IntersectionObserver;
  if (!Observer) return () => {};
  const shown = new Set();
  const pending = new Set();
  const observer = new Observer(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !pending.delete(target)) continue;
      observer.unobserve(target);
      const panel = target.closest('[data-usage-panel]');
      if (!panel || !host.contains(panel)) continue;
      const id = panel.dataset.usagePanel;
      if (shown.has(id)) continue;
      shown.add(id);
      if (!motionEnabled(host)) continue;
      target.querySelectorAll('.agy-fill').forEach((bar, index) => {
        bar.animate?.([{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], {
          duration: 580, delay: Math.min(index, 4) * 65, fill: 'backwards', easing: 'cubic-bezier(.2,.7,.25,1)',
        });
      });
      target.animate?.([{ transform: 'translateY(12px)', opacity: 0.6 },
        { transform: 'translateY(0)', opacity: 1 }], { duration: 340, easing: 'ease-out' });
    }
  }, { threshold: 0.08 });
  signal.addEventListener('abort', () => { observer.disconnect(); pending.clear(); }, { once: true });
  return () => {
    for (const node of pending) {
      if (host.contains(node)) continue;
      observer.unobserve(node);
      pending.delete(node);
    }
    for (const panel of host.querySelectorAll('[data-usage-panel]')) {
      if (shown.has(panel.dataset.usagePanel)) continue;
      const node = panel.querySelector('.agy-quota-grid');
      if (!node || pending.has(node) || !node.querySelector('.agy-fill')) continue;
      pending.add(node);
      observer.observe(node);
    }
  };
}
