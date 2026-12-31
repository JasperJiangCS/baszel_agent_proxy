import { escapeHtml as esc, quotaReading, quotaTone } from '../api.js';
import { ICONS } from './shared.js';

// One navigation/action contract for overview and detail. Domain controllers
// decide eligibility and perform operations; this module only renders them.
export const panels = Object.freeze({
  agy: { name: 'Antigravity', hash: '#antigravity', icon: ICONS.sparkle, overview: 'Antigravity Overview',
    refreshId: 'agy-refresh-btn', select: 'select-profile', rail: '切换账号 Profile', refresh: 'refresh', open: 'open-detail', close: 'close-detail' },
  sub2api: { name: 'Sub2API', hash: '#sub2api', icon: ICONS.gateway, overview: 'Sub2API 额度',
    select: 'select-sub2api-account', rail: '切换 Sub2API 账号', refresh: 'refresh-sub2api', open: 'open-sub2api-detail', close: 'close-sub2api-detail' },
  gemini: { name: 'Gemini App2API', hash: '#gemini', icon: ICONS.gemini, overview: 'Gemini App2API 额度',
    select: 'gemini-select', rail: '切换 Gemini 账号', refresh: 'gemini-all', open: 'open-gemini-detail', close: 'close-gemini-detail' },
});

// Small stroke icons follow the same 24-unit grid as the Beszel system rows.
const symbols = {
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 11h18m-13 5h3"/>',
  timer: '<circle cx="12" cy="14" r="8"/><path d="M10 2h4m-2 12 3-3m3-3 2-2"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
};

function symbol(name) {
  return `<svg class="agy-symbol" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">${symbols[name]}</svg>`;
}

export function accountMeta(identity, sync, warn = false) {
  return `<div class="agy-meta">
    ${identity ? `<div>${symbol('user')}<span>${esc(identity)}</span></div>` : ''}
    <div class="${warn ? 'agy-subtitle-warn' : ''}">${symbol('clock')}<span>${esc(sync)}</span></div>
  </div>`;
}

export function badge(text, tone = 'muted', { title = '', dot = '', pulse = false } = {}) {
  if (!text) return '';
  return `<span class="agy-badge agy-badge-${esc(tone)}" title="${esc(title)}">${dot
    ? `<span class="agy-dot agy-dot-${esc(dot)}${pulse ? ' agy-dot-pulse' : ''}" aria-hidden="true"></span>` : ''}${esc(text)}</span>`;
}

function consoleLink(raw) {
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password ||
        /^(localhost\.?|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)) return '';
    return `<a class="agy-btn" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">控制台 ↗</a>`;
  } catch { return ''; }
}

export function accountRail(provider, selected, items) {
  if (!items.length) return '';
  const { select, rail } = panels[provider];
  const index = Math.max(0, items.findIndex(item => item.id === selected));
  return `<div class="agy-profile-bar${items.length > 2 ? ' is-scrollable' : ''}" role="group"
    data-rail="${provider}" aria-label="${rail}">${items.map((item, i) => {
    const current = i === index;
    return `<button type="button" aria-pressed="${current}" class="agy-profile-tab${current ? ' is-active' : ''}" data-action="${select}" data-value="${esc(item.id)}" title="${esc(item.title || item.label)}">
      ${current ? '<span class="agy-tab-plate" aria-hidden="true"></span>' : ''}
      <span class="agy-profile-tab-top"><span class="agy-dot agy-dot-${esc(item.dot || 'off')}" aria-hidden="true"></span>
        <span class="agy-profile-tab-label">${esc(item.label)}</span></span>
      <span class="agy-profile-tab-meta"><span class="agy-profile-tab-sub">${esc(item.subtitle)}</span>
        <span class="agy-profile-tab-pct${item.color ? '' : ' is-muted'}" ${item.color ? `style="color:${esc(item.color)}"` : ''} title="${esc(item.hint || '')}">${esc(item.value || '—')}</span></span>
    </button>`;
  }).join('')}</div>`;
}

// A provider can report remaining, used, or an unspecified raw percentage.
// Never convert the displayed measurement or imply missing data is zero.
export function quotaMeter({ label, key = label, percent, meaning = 'remaining', weekly = false, muted = false, timing, annotation = '' }) {
  const { pct, text } = quotaReading(percent, meaning);
  const known = pct !== null;
  const prefix = meaning === 'remaining' ? '剩余' : meaning === 'used' ? '已用' : '原始比例';
  const tone = !known || muted || meaning === 'raw' ? 'neutral' : quotaTone(meaning === 'used' ? 100 - pct : pct);
  const accessible = known ? `role="meter" aria-label="${esc(label)}${prefix}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-valuetext="${prefix} ${esc(text)}"` : 'aria-hidden="true"';
  return `<div class="agy-bucket" data-meter="${esc(meaning)}:${esc(key)}" data-tone="${tone}">
    <span class="agy-bucket-label">${symbol(weekly ? 'calendar' : 'timer')}<span>${esc(label)}</span></span>
    <div class="agy-track" ${accessible}>${known ? `<div class="agy-fill" style="width:${pct}%"></div>` : ''}</div>
    <span class="agy-bucket-pct"><span>${prefix}</span> ${esc(text)}</span>
    <div class="agy-bucket-reset"><span>${timing}</span>${annotation}</div>
  </div>`;
}

export function poolAction({ action, value, label, title, highlight = false, busy = false, disabled = false }) {
  const arg = value == null ? '' : ` data-value="${esc(value)}"`;
  return `<button type="button" class="agy-btn agy-btn-sm agy-pool-ping-btn${highlight ? ' is-highlight' : ''}"
    data-action="${esc(action)}"${arg} title="${esc(title || label)}" ${disabled || busy ? 'disabled' : ''}>${esc(busy ? '请求中…' : label)}</button>`;
}

export function quotaPool({ name, summary, title, action = '', body }) {
  return `<div class="agy-pool"><div class="agy-pool-head">
    <div class="agy-pool-head-left"><span class="agy-pool-name">${esc(name)}</span>
      ${summary ? `<span class="agy-pool-models" title="${esc(title || summary)}">${esc(summary)}</span>` : ''}</div>
    ${action}</div><div class="agy-pool-body">${body}</div></div>`;
}

export function quotaGrid(pools) {
  return `<div class="agy-grid agy-quota-grid">${pools.join('')}</div>`;
}

function glance(p, items) {
  if (!items?.length) return '';
  return `<a class="agy-glance-wrap" href="/${p.hash}" data-action="${p.open}" aria-label="进入 ${p.name} 控制面板">
    <div class="agy-glance-grid">${items.map(([label, value, title, note]) => `<div class="agy-glance-item">
      <span class="agy-glance-label">${esc(label)}</span><span class="agy-glance-val" title="${esc(title ?? value)}">${esc(value)}</span>
      ${note ? `<span class="agy-glance-note">${esc(note)}</span>` : ''}</div>`).join('')}</div></a>`;
}

export function usagePanel(provider, {
  detail, badges = '', subtitle = '', tools = '', busy = false, disabled = false,
  refreshLabel = '刷新', adminUrl, version, filters = '', rail = '', alerts = '', quota = '', summary, extra = '',
}) {
  const p = panels[provider];
  const name = `${p.name} 控制面板`;
  const refresh = `<button type="button" class="agy-btn agy-usage-refresh" ${p.refreshId ? `id="${p.refreshId}"` : ''}
    data-action="${p.refresh}" aria-label="${esc(refreshLabel)} ${p.name}" title="${esc(refreshLabel)}" ${busy || disabled ? 'disabled' : ''}>
    ${ICONS.refresh(busy)}<span>${busy ? '刷新中' : esc(refreshLabel)}</span></button>`;
  const release = version
    ? `<small class="agy-gateway-version" title="网关版本 v${esc(version)}">v${esc(version)}</small>` : '';
  const nav = detail ? `<div class="agy-detail-topbar"><a class="agy-btn" href="/" data-action="${p.close}">← 返回概览</a>${consoleLink(adminUrl)}</div>` : '';
  const more = detail ? '' : `<a class="agy-btn agy-btn-detail" href="/${p.hash}" data-action="${p.open}">详情${symbol('chevron')}</a>`;
  return `<section class="agy-card agy-usage" data-usage-panel="${provider}" aria-label="${detail ? name : p.overview}">
    ${nav}<div class="agy-usage-head">
      <h2 class="agy-title">${p.icon}<span>${p.name}</span>${release}</h2>
      <div class="agy-actions">${refresh}${more}</div></div>
    <div class="agy-panel-body">
      <div>${badges || tools ? `<div class="agy-usage-info"><div class="agy-title-row">${badges}</div>${tools ? `<div class="agy-actions">${tools}</div>` : ''}</div>` : ''}
        ${subtitle}${filters}</div>
      <div class="agy-rail-slot">${rail}</div>
      <div>${alerts}</div>
      <div class="agy-swipe-frame"><div class="agy-account-content">${quota}${detail ? '' : glance(p, summary)}</div></div>
      <div>${extra}</div>
    </div>
  </section>`;
}
