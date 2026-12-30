import { escapeHtml as esc } from '../api.js';
import { motionEnabled, translate } from './motion.js';

// Keys are unique within a rendered view, including repeated model cards.
// Only pass HTML produced by a renderer to the content slots below.
export function segments({ action, label, options, selected, key = action, disabled = false, swipe = false }) {
  return `<div class="agy-seg" role="group" aria-label="${esc(label)}" data-control="seg:${esc(key)}"
    data-selected="${esc(selected)}" ${swipe ? 'data-swipe' : ''}>
    ${options.map(([value, text, title]) => {
      const active = selected === value;
      return `<button type="button" class="agy-seg-btn${active ? ' is-active' : ''}"
        data-action="${esc(action)}" data-value="${esc(value)}" aria-pressed="${active}"
        ${title ? `title="${esc(title)}"` : ''} ${disabled ? 'disabled' : ''}>
        ${active ? '<span class="agy-seg-plate" aria-hidden="true"></span>' : ''}<span>${esc(text)}</span>
      </button>`;
    }).join('')}
  </div>`;
}

export function settingSwitch({ id, action, label, checked, pending, disabled = false }) {
  const saving = typeof pending === 'boolean';
  const target = saving ? pending : Boolean(checked);
  return `<button type="button" role="switch" class="agy-switch" id="${esc(id)}" data-control="switch:${esc(id)}"
    data-action="${esc(action)}" data-selected="${target}" aria-checked="${Boolean(checked)}"
    aria-label="${esc(label)}" aria-busy="${saving}" ${saving || disabled ? 'disabled' : ''}>
    <span class="agy-switch-track"><span class="agy-switch-thumb"></span></span>
  </button>`;
}

export function foldButton({ id, action, value, target, label, expanded, title, tone = '' }) {
  return `<button type="button" class="agy-fold-button ${esc(tone)}" ${id ? `id="${esc(id)}"` : ''}
    data-action="${esc(action)}" ${value != null ? `data-value="${esc(value)}"` : ''}
    aria-expanded="${Boolean(expanded)}" aria-controls="${esc(target)}" ${title ? `title="${esc(title)}"` : ''}>
    <span>${esc(label)}</span><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
  </button>`;
}

export function fold(id, expanded, content) {
  return `<div class="agy-fold" id="${esc(id)}" data-control="fold:${esc(id)}" data-selected="${Boolean(expanded)}"
    ${expanded ? '' : 'inert aria-hidden="true"'}>${expanded ? `<div class="agy-fold-body">${content}</div>` : ''}</div>`;
}

// Build a native picker from the sections actually available in this view.
// It scrolls in-place: no routes, network requests or new browser history.
function detailSections(root) {
  return Array.from(root.children).filter(node => node.matches('section.agy-card:not(.agy-usage)'));
}

export function prepareSectionMenu(fragment) {
  const bar = fragment.querySelector('.agy-detail-topbar');
  if (!bar) return;
  const sections = detailSections(fragment);
  if (sections.length < 2) return;
  const select = fragment.ownerDocument.createElement('select');
  select.className = 'agy-section-menu';
  select.setAttribute('aria-label', '跳到详情分区');
  const option = (label, value) => {
    const item = fragment.ownerDocument.createElement('option');
    item.textContent = label;
    item.value = value;
    select.append(item);
  };
  option('目录', '');
  sections.forEach((section, i) => option(section.querySelector('h3')?.textContent || section.ariaLabel, String(i)));
  bar.firstElementChild.after(select);
}

export function sizeSegments(root) {
  const groups = Array.from(root.querySelectorAll('.agy-seg[data-swipe]'));
  const overflow = groups.map(node => node.scrollWidth > node.clientWidth + 1);
  groups.forEach((group, i) => group.classList.toggle('is-overflowing', overflow[i]));
}

// Only local, reversible filters allow swiping. Persistent settings and OAuth
// mode changes require an explicit tap/keyboard activation. Native scrolling
// wins when a segment group is wider than the available space.
export function bindControls(root, signal) {
  const view = root.ownerDocument?.defaultView ?? window;
  view.addEventListener('resize', () => sizeSegments(root), { signal });
  root.addEventListener('change', event => {
    const select = event.target;
    if (!select.matches('.agy-section-menu') || !select.value) return;
    const section = detailSections(root)[Number(select.value)];
    select.value = '';
    if (!section) return;
    section.scrollIntoView({ block: 'start', behavior: motionEnabled(root) ? 'smooth' : 'instant' });
    const heading = section.querySelector('h3');
    if (heading) {
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
    }
  }, { signal });
  let drag = null;
  let blockClick = false;
  const stop = () => {
    if (drag?.plate && drag.moved) {
      drag.plate.style.removeProperty('transform');
      if (drag.group.isConnected && !signal.aborted && drag.shift) {
        drag.plate.animate?.([{ transform: translate(drag.shift) }, { transform: 'none' }],
          { duration: 220, easing: 'ease-out' });
      }
    }
    drag = null;
  };
  signal.addEventListener('abort', stop, { once: true });
  const passive = { signal, passive: true };
  root.addEventListener('pointerdown', event => {
    stop();
    blockClick = false;
    if (!event.isPrimary || event.pointerType !== 'touch' || event.clientX < 24 || event.clientX > view.innerWidth - 24) return;
    const group = event.target.closest('.agy-seg[data-swipe]');
    if (!group || group.scrollWidth > group.clientWidth + 1) return;
    const from = group.querySelector('[aria-pressed="true"]');
    if (!from || from.disabled) return;
    const plate = from.querySelector('.agy-seg-plate');
    const box = from.getBoundingClientRect();
    drag = { group, plate, from, id: event.pointerId, x: event.clientX, y: event.clientY,
      left: box.left, right: box.right, bounds: group.getBoundingClientRect(), moved: false, animate: motionEnabled(root) };
  }, passive);
  root.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    if (!drag.moved && Math.abs(event.clientY - drag.y) > Math.abs(dx)) return stop();
    if (!drag.moved && Math.abs(dx) < 9) return;
    drag.moved = true;
    const { bounds, left, right } = drag;
    if (drag.animate) {
      drag.shift = Math.min(bounds.right - right, Math.max(bounds.left - left, dx));
      drag.plate.style.transform = translate(drag.shift);
    }
  }, passive);
  root.addEventListener('pointercancel', stop, passive);
  root.addEventListener('pointerup', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const { group, moved, bounds, from, x } = drag;
    if (!moved || !group.isConnected) return stop();
    blockClick = true;
    const dx = event.clientX - x;
    if (Math.abs(dx) < 22 || event.clientY < bounds.top - 16 || event.clientY > bounds.bottom + 16) return stop();
    const point = Math.min(bounds.right - 4, Math.max(bounds.left + 4, event.clientX));
    const target = Array.from(group.children).find(node => {
      const rect = node.getBoundingClientRect();
      return point >= rect.left && point <= rect.right;
    });
    if (target && target !== from && !target.disabled) target.click();
    stop();
  }, passive);
  root.addEventListener('click', event => {
    if (blockClick && event.detail && event.target.closest('.agy-seg')) {
      event.preventDefault();
      event.stopImmediatePropagation();
      blockClick = false;
    }
  }, { capture: true, signal });
  root.addEventListener('keydown', event => {
    const tab = event.target.closest('.agy-seg-btn');
    if (!tab || event.metaKey || event.ctrlKey || event.altKey) return;
    const next = { ArrowRight: tab.nextElementSibling, ArrowLeft: tab.previousElementSibling,
      Home: tab.parentElement.firstElementChild, End: tab.parentElement.lastElementChild }[event.key];
    if (!next?.focus || next.disabled) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
    if (tab.parentElement.hasAttribute('data-swipe')) next.click();
  }, { signal });
}
