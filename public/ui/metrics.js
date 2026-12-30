import { escapeHtml } from '../api.js';

export const countFormat = new Intl.NumberFormat('zh-CN');
const compactFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
export function count(value) {
  return Number.isFinite(value) ? countFormat.format(value) : '—';
}

export function compactCount(value) {
  return value >= 100_000 ? compactFormat.format(value) : count(value);
}

export function empty(text) {
  return `<p class="agy-empty" role="status">${escapeHtml(text)}</p>`;
}

export function warning(text) {
  return text ? `<p class="agy-subtitle agy-subtitle-warn" role="status">${escapeHtml(text)}</p>` : '';
}

export function kpi(label, value, sub = '', title = value) {
  return `<div class="agy-kpi-box"><span class="agy-kpi-label">${escapeHtml(label)}</span>
    <span class="agy-kpi-val" title="${escapeHtml(title)}">${escapeHtml(value)}</span>${
      sub ? `<span class="agy-kpi-sub">${escapeHtml(sub)}</span>` : ''
    }</div>`;
}
