import { prepareSectionMenu } from './controls.js';
import { captureControls, transitionControls } from './control-motion.js';
import { captureRails, restoreRails } from './interactions.js';

// A template lives in an inert document with no running animation timeline.
// Patch a known reading in place: the live fill's CSS transition can then
// retarget from its painted width, even if another update is still running.
function patchMeter(old, next) {
  old.dataset.tone = next.dataset.tone;
  const current = old.querySelector('[role="meter"]');
  const incoming = next.querySelector('[role="meter"]');
  if (!current || !incoming || current.isEqualNode(incoming)) return;
  for (const attr of ['aria-valuenow', 'aria-valuetext']) {
    current.setAttribute(attr, incoming.getAttribute(attr));
  }
  current.firstElementChild.setAttribute('style', incoming.firstElementChild.getAttribute('style'));
}

// These containers have element-only children. Adding a wakeup message or
// a newly reported window must not remount the other meters in the pool.
function patchItems(old, next) {
  const items = Array.from(next.children);
  items.forEach((item, i) => {
    if (old.children[i]) patchSection(old.children[i], item);
    else old.appendChild(item);
  });
  while (old.children.length > items.length) old.lastElementChild.remove();
}

// Preserve stable controls across async writes. In particular a quick reply
// must not replace an animating switch just to remove its busy state. Never
// patch arbitrary form values or SVG: only descend through matching layouts.
function patchSection(old, next) {
  if (old.isEqualNode(next)) return;
  if (old.dataset.meter && old.dataset.meter === next.dataset.meter) patchMeter(old, next);
  if (old.className === next.className && old.matches('.agy-pool-body, .agy-quota-grid')) {
    patchItems(old, next);
    return;
  }
  // A reading can change during a swipe. Preserve the rail unless its
  // selection or members changed (interactions.js reconciles those).
  if (old.hasAttribute('data-rail') && Array.from(old.children).some((tab, i) =>
    tab.dataset.value !== next.children[i]?.dataset.value ||
    tab.getAttribute('aria-pressed') !== next.children[i]?.getAttribute('aria-pressed'))) {
    old.replaceWith(next);
    return;
  }
  const key = next.dataset.control;
  const stable = key && key === old.dataset.control && next.dataset.selected === old.dataset.selected;
  if (stable && key.startsWith('switch:')) {
    for (const attr of ['aria-busy', 'aria-checked', 'aria-label']) old.setAttribute(attr, next.getAttribute(attr));
    old.disabled = next.disabled;
    return;
  }
  if (stable && key.startsWith('fold:') && next.hasAttribute('inert')) return;
  if (stable && key.startsWith('seg:') && old.children.length === next.children.length &&
      Array.from(next.children).every((child, i) => child.dataset.value === old.children[i].dataset.value &&
        child.textContent === old.children[i].textContent && child.title === old.children[i].title)) {
    Array.from(next.children).forEach((child, i) => { old.children[i].disabled = child.disabled; });
    return;
  }
  if (old.tagName === next.tagName && ['DIV', 'SECTION'].includes(old.tagName) &&
      old.children.length && old.childNodes.length === next.childNodes.length &&
      old.attributes.length === next.attributes.length &&
      Array.from(old.attributes).every(attr => next.getAttribute(attr.name) === attr.value) &&
      Array.from(old.childNodes).every((child, i) => child.nodeType === 1 ?
        next.childNodes[i].nodeType === 1 : child.isEqualNode(next.childNodes[i]))) {
    Array.from(next.children).forEach((child, i) => patchSection(old.children[i], child));
    return;
  }
  old.replaceWith(next);
}

// Keep the viewport node alive while an asynchronous account change goes
// from selection to loading to data. Replacing it aborts an iOS drag/slide.
function patchPanel(old, next) {
  const body = old.querySelector('.agy-panel-body');
  const incoming = next.querySelector('.agy-panel-body');
  if (!body || !incoming || old.children.length !== next.children.length ||
      body.children.length !== incoming.children.length) return false;
  const account = old.querySelector('[data-rail] .is-active')?.dataset.value;
  const sameAccount = account && account === next.querySelector('[data-rail] .is-active')?.dataset.value;
  function patch(source, target) {
    for (const [i, part] of Array.from(target.children).entries()) {
      const current = source.children[i];
      if (current === body) patch(body, incoming);
      else if (current.classList.contains('agy-swipe-frame')) {
        const view = current.firstElementChild;
        const content = part.firstElementChild;
        if (sameAccount) patchItems(view, content);
        else view.replaceChildren(...content.children);
      } else patchSection(current, part);
    }
  }
  patch(old, next);
  return true;
}

// Do not replace an unchanged card when another provider finishes loading.
// This keeps native momentum, focus and active gestures alive across polling.
function updateChildren(host, html) {
  if (!host.ownerDocument) {
    host.innerHTML = html;
    return;
  }
  const template = host.ownerDocument.createElement('template');
  template.innerHTML = html;
  prepareSectionMenu(template.content);
  const render = Array.from(template.content.children);
  for (const [i, next] of render.entries()) {
    const old = host.children[i];
    if (!old) host.appendChild(next);
    else if (!old.isEqualNode(next)) {
      const id = old.dataset.usagePanel;
      if (id && id === next.dataset.usagePanel && patchPanel(old, next)) continue;
      if (!id && !next.dataset.usagePanel) patchSection(old, next);
      else old.replaceWith(next);
    }
  }
  while (host.children.length > render.length) host.lastElementChild.remove();
}

export function renderHostWithPreservedScroll(
  host,
  {
    detailMode = false,
    html = '',
    routeChanged = false,
    activeElement = null,
  } = {}
) {
  if (!host) return;
  const savedRails = captureRails(host);
  const controls = routeChanged ? new Map() : captureControls(host);
  const activeInHost = activeElement && host.contains?.(activeElement) ? activeElement : null;
  const focusedAction = activeInHost ? activeInHost.dataset?.action : null;
  const focusedValue = focusedAction ? activeInHost.dataset?.value : null;
  const savedInput =
    activeInHost &&
    activeInHost.id &&
    (activeInHost.tagName === 'INPUT' || activeInHost.tagName === 'TEXTAREA')
      ? {
          id: activeInHost.id,
          value: activeInHost.value,
          selectionStart: activeInHost.selectionStart,
          selectionEnd: activeInHost.selectionEnd,
        }
      : null;

  host.className = detailMode
    ? 'container agy-mode-detail agy-stack'
    : 'container agy-mode-overview agy-stack';
  updateChildren(host, html);
  const switched = restoreRails(host, savedRails, routeChanged);
  // A group filter can change the active account in the same render. Keep
  // that selector's transition, never the outgoing account's disclosure body.
  if (switched) {
    for (const [key, { node }] of controls) {
      if (!node.hasAttribute('data-swipe')) controls.delete(key);
    }
  }
  transitionControls(host, controls);
  if (activeInHost && host.contains?.(activeInHost)) return;

  if (savedInput) {
    const nextInput = Array.from(host.querySelectorAll?.('input, textarea') || []).find(
      (el) => el.id === savedInput.id
    );
    if (nextInput) {
      if (typeof savedInput.value === 'string') nextInput.value = savedInput.value;
      nextInput.focus?.({ preventScroll: true });
      if (
        Number.isFinite(savedInput.selectionStart) &&
        Number.isFinite(savedInput.selectionEnd)
      ) {
        try {
          nextInput.setSelectionRange?.(savedInput.selectionStart, savedInput.selectionEnd);
        } catch {
          // Input type may not support selection ranges.
        }
      }
    }
  } else if (focusedAction) {
    Array.from(host.querySelectorAll?.('[data-action]') || [])
      .find((el) => el.dataset?.action === focusedAction && el.dataset?.value === focusedValue &&
        el.tagName === activeInHost.tagName && !el.closest?.('[inert]'))
      ?.focus?.({ preventScroll: true });
  }
}
