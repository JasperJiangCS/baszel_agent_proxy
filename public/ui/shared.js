import { escapeHtml, formatRelativeTime } from '../api.js';

export const ICONS = {
  gemini: `<svg class="agy-title-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 0Q13.7 10.3 24 12Q13.7 13.7 12 24Q10.3 13.7 0 12Q10.3 10.3 12 0"/></svg>`,
  sparkle: `<svg class="agy-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 4.7L18.6 9.6l-4.7 1.9L12 16.2l-1.9-4.7L5.4 9.6l4.7-1.9L12 3z"></path></svg>`,
  gateway: `<svg class="agy-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/></svg>`,
  switchAccount: `<svg class="agy-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3h5v5"></path><path d="M8 3H3v5"></path><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"></path><path d="m15 9 6-6"></path></svg>`,
  refresh: (spinning) =>
    `<svg class="agy-btn-icon ${spinning ? 'agy-spin' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path></svg>`,
  spinner: `<svg class="agy-btn-icon agy-spin agy-modal-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>`,
  checkCircle: `<svg class="agy-success-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="m9 12 2 2 4-4"></path></svg>`,
};

const ERROR_TEXT_URL_RE = /(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)/g;
const TRAILING_URL_PUNCT_RE = /[),.;:!?'"\]>]+$/;

export function renderErrorText(text, { linkLabel = '打开验证链接' } = {}) {
  const raw = String(text ?? '');
  if (!raw) return '';
  return raw
    .split(ERROR_TEXT_URL_RE)
    .map((part, index) => {
      if (index % 2 === 1) {
        const cleanUrl = part.replace(TRAILING_URL_PUNCT_RE, '');
        const trailing = part.slice(cleanUrl.length);
        if (!/^https?:\/\/[^/\s]+/i.test(cleanUrl)) {
          return escapeHtml(part).replace(/\r?\n/g, '<br>');
        }
        return `<a class="agy-inline-link" href="${escapeHtml(cleanUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkLabel)}</a>${escapeHtml(trailing)}`;
      }
      return escapeHtml(part).replace(/\r?\n/g, '<br>');
    })
    .join('');
}

export function renderWakeupStatusHtml(wakeRecord) {
  if (!wakeRecord || !wakeRecord.lastStatus) return '';
  const triggerLabel =
    wakeRecord.lastTrigger === 'auto-weekly' ? '周刷新自动激活' : '手动触发请求';
  const statusOk = wakeRecord.lastStatus === 'ok';
  const timeStr = wakeRecord.lastAt ? formatRelativeTime(wakeRecord.lastAt) : '';
  const statusParts = [
    statusOk ? '✓' : '✕',
    triggerLabel,
    statusOk ? '成功' : `失败（${wakeRecord.lastError || '请求异常'}）`,
  ];
  if (timeStr) statusParts.push(timeStr);
  if (statusOk && wakeRecord.lastModel) statusParts.push(wakeRecord.lastModel);
  return `<div class="agy-wakeup-status ${statusOk ? 'is-ok' : 'is-error'}" title="${escapeHtml(
    wakeRecord.lastError || ''
  )}">${escapeHtml(statusParts.join(' · '))}</div>`;
}

export function renderVersionBannerHtml(staleVersion) {
  if (!staleVersion) return '';
  return `<div class="agy-version-banner" role="status" aria-live="polite">
    <span>检测到面板版本已更新（${escapeHtml(staleVersion)}），刷新页面以加载最新界面。</span>
    <button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-action="reload-page">立即刷新</button>
  </div>`;
}
