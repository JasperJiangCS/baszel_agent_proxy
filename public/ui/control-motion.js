import { sizeSegments } from './controls.js';
import { motionEnabled, translate } from './motion.js';

const spring = { duration: 340, easing: 'cubic-bezier(.2,.8,.2,1.06)' };
const ease = { duration: 270, easing: 'cubic-bezier(.22,.68,.22,1)' };

// Animate a transition between *states* even when the view renderer replaced
// the underlying nodes. No transitions on a newly loaded profile or poll.
export function captureControls(root) {
  const map = new Map();
  if (!root.ownerDocument) return map;
  for (const node of root.querySelectorAll('[data-control]')) {
    const { control, selected } = node.dataset;
    if (node.parentElement?.closest('[inert]')) continue;
    const plate = control.startsWith('seg:') && node.querySelector('.agy-seg-plate');
    const shift = plate && plate.style.transform ? new DOMMatrix(plate.style.transform).m41 : 0;
    const height = control.startsWith('fold:') && node.getAnimations?.().length ? node.offsetHeight : null;
    map.set(control, { selected, node, left: node.scrollLeft, shift, height });
  }
  return map;
}

function movePlate(group, before) {
  const next = group.querySelector('.is-active');
  if (!next) return;
  const old = Array.from(group.children).find(node => node.dataset.value === before.selected);
  const plate = next.querySelector('.agy-seg-plate');
  if (old) {
    const diff = old.offsetLeft - next.offsetLeft + before.shift;
    const ratio = old.offsetWidth / Math.max(1, next.offsetWidth);
    plate.animate([{ transform: `${translate(diff)} scaleX(${ratio})` }, { transform: 'none' }], spring);
  } else {
    plate.animate([{ opacity: 0, transform: 'scale(.85)' }, { opacity: 1, transform: 'none' }], ease);
  }
}

function moveThumb(button) {
  const on = button.dataset.selected === 'true';
  const start = on ? 0 : 20;
  const end = 20 - start;
  button.querySelector('.agy-switch-thumb').animate([
    { transform: translate(start) },
    { transform: `${translate(10)} scaleX(1.15)`, offset: 0.35 },
    { transform: translate(end) },
  ], spring);
  const off = 'var(--switch-off)';
  const active = 'var(--usage-good)';
  button.querySelector('.agy-switch-track').animate([
    { backgroundColor: on ? off : active }, { backgroundColor: on ? active : off },
  ], ease);
}

function reveal(root, node, before) {
  const old = before.node;
  const open = node.dataset.selected === 'true';
  // Closing markup contains no hidden content. Keep only the outgoing body,
  // inert and inaccessible, until its height has actually reached zero.
  if (!open && old.firstElementChild) node.append(old.firstElementChild);
  const body = node.firstElementChild;
  if (!body) return;
  const height = `${body.offsetHeight}px`;
  const from = before.height != null ? `${before.height}px` : open ? '0px' : height;
  const animation = node.animate([{ height: from, opacity: open ? 0.3 : 1 },
    { height: open ? height : '0px', opacity: open ? 1 : 0 }], {
    ...ease, duration: open ? 320 : 235,
  });
  const arrow = root.querySelector(`[aria-controls="${CSS.escape(node.id)}"] svg`);
  arrow?.animate([{ transform: `rotate(${open ? 0 : 180}deg)` },
    { transform: `rotate(${open ? 180 : 0}deg)` }], ease);
  if (!open) {
    const release = () => { if (body.parentNode === node) body.remove(); };
    animation.finished.then(release, release);
  }
}

function changeRegion(node, old) {
  if (node.matches('.agy-codex-history')) {
    const bars = old.querySelectorAll('.agy-codex-bar');
    node.querySelectorAll('.agy-codex-bar').forEach((bar, i) => {
      bar.animate([{ height: bars[i]?.style.height || '0%' }, { height: bar.style.height }], ease);
    });
    return;
  }
  if (node.matches('.agy-chart-box')) {
    node.querySelector('svg')?.animate([{ clipPath: 'inset(0 100% 0 0)' },
      { clipPath: 'inset(0 0 0 0)' }], { duration: 430, easing: 'ease-out' });
  }
  node.animate([{ opacity: 0.35, transform: 'translateY(7px)' },
    { opacity: 1, transform: 'none' }], ease);
}

export function transitionControls(root, saved) {
  if (!root.ownerDocument) return;
  sizeSegments(root);
  const animate = motionEnabled(root);
  for (const node of root.querySelectorAll('[data-control]')) {
    const { control, selected } = node.dataset;
    const before = saved.get(control);
    if (before?.node === node) continue;
    const changed = before && before.selected !== selected;
    const kind = control.split(':', 1)[0];
    if (kind === 'seg') {
      if (before) node.scrollLeft = before.left;
      const active = node.querySelector('.is-active');
      if (active && (!before || changed) && node.scrollWidth > node.clientWidth + 1) {
        node.scrollTo({ left: active.offsetLeft - (node.clientWidth - active.offsetWidth) / 2,
          behavior: animate && changed ? 'smooth' : 'instant' });
      }
    }
    if (!animate || !changed || !node.animate) continue;
    if (kind === 'seg') movePlate(node, before);
    if (kind === 'switch') moveThumb(node);
    if (kind === 'fold') reveal(root, node, before);
    if (kind === 'region') changeRegion(node, before.node);
  }
}
