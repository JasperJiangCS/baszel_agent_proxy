import { escapeHtml as esc, formatDurationMinutes, formatRelativeTime, getBarColor, quotaReading } from '../api.js';
import { count, empty, kpi, warning } from '../ui/metrics.js';
import { accountMeta, accountRail, badge, poolAction, quotaGrid, quotaMeter, quotaPool, usagePanel } from '../ui/panel.js';
import { gatewaySection, modelSection, stamp } from './sections.js';

const statuses = new Map([
  ['ready', ['可调度', 'pro', 'ok']], ['busy', ['忙碌', 'warn', 'warn']],
  ['disabled', ['停用', 'muted', 'off']], ['login', ['需登录', 'danger', 'danger']],
  ['excluded', ['路由排除', 'muted', 'off']], ['cooldown', ['冷却', 'warn', 'warn']],
]);
const status = a => statuses.get(a.status) ?? ['暂不可用', 'warn', 'warn'];
const expired = r => r?.refreshAt && r.refreshAt <= Date.now();
const stale = a => !a.observedAt || Date.now() - a.observedAt > 600_000 || ['error', 'missing'].includes(a.quotaStatus);

function switcher(accounts, selected) {
  return accountRail('gemini', selected, accounts.map(a => {
    const [state, , dot] = status(a);
    const current = a.rows.find(r => r.kind === 'current' && r.used);
    const weekly = a.rows.find(r => r.kind === 'weekly' && r.used);
    const { pct, text } = quotaReading(current?.percent, 'used');
    const outdated = stale(a) || expired(current);
    return {
      id: a.id, label: a.label.split('@')[0], title: a.label, dot,
      value: pct !== null ? `已用 ${text}${outdated ? ' *' : ''}` : '—', hint: '当前窗口已用比例',
      color: pct !== null && !outdated ? getBarColor(100 - pct) : '',
      subtitle: weekly ? `周用 ${quotaReading(weekly.percent, 'used').text}` : state,
    };
  }));
}

function windowTime(r) {
  if (!r.refreshAt) return '更新时间未知';
  if (expired(r)) return '窗口已过 · 待同步';
  const minutes = Math.max(1, Math.ceil((r.refreshAt - Date.now()) / 60_000));
  return `<time datetime="${new Date(r.refreshAt).toISOString()}">${formatDurationMinutes(minutes)}后更新 · ${stamp(r.refreshAt)}</time>`;
}

function quotaNotes(a) {
  const notes = [];
  if (a.quotaStatus === 'error') notes.push(`查询失败${a.quotaError ? ' · ' + a.quotaError : ''}`);
  if (a.quotaStatus === 'missing') notes.push('未返回新数值');
  if (a.rows.length && stale(a)) notes.push('旧快照');
  if (a.status === 'cooldown' && a.cooldownUntil) notes.push(`冷却至 ${stamp(a.cooldownUntil)}`);
  return warning(notes.join(' · '));
}

function quota(s, a) {
  const action = poolAction({ action: 'gemini-single', value: a.id, label: '查此账号',
    title: '只更新当前账号的 Google 用量，不调用模型', busy: s.busy === `single:${a.id}`, disabled: s.busy || !a.canRefresh });
  const body = a.rows.map(r => quotaMeter({
    label: r.label, weekly: r.kind === 'weekly', percent: r.percent, meaning: r.used ? 'used' : 'raw',
    muted: expired(r) || stale(a), timing: windowTime(r),
  })).join('') || empty('Google 尚未提供额度窗口');
  return quotaGrid([quotaPool({ name: 'Gemini App', action, body })]);
}

function accountDetails(a) {
  return `<p class="agy-subtitle">窗口更新不保证回满。查用量不调用模型。</p>
    ${a.subscriptionStatus === 'error' ? warning('订阅查询失败，套餐可能过时') : ''}
    <div class="agy-kpi-grid">
      ${kpi('账号调用', count(a.requests), `失败 ${count(a.failures)} 次`)}
      ${kpi('进行中', count(a.inFlight), `最近 ${stamp(a.lastUsedAt)}`)}
      ${kpi('账号登录', a.signedIn ? '已登录' : '未确认', a.terms === 'accepted' ? '已接受条款' : '条款待核实')}
      ${kpi('用量采集', stamp(a.observedAt), `最近查询 ${stamp(a.lastAttemptAt)}`)}
    </div>
    ${a.lastError ? `<p class="agy-subtitle">上次调用错误 · ${stamp(a.lastErrorAt)} · ${esc(a.lastError)}</p>` : ''}`;
}

export function renderGeminiHtml(s, detail = false) {
  if (!s || s.data?.disabled) return detail ? usagePanel('gemini', {
    detail, disabled: true, quota: empty('Gemini 面板未启用或无权访问'),
  }) : '';
  const data = s.data;
  const accounts = data?.accounts ?? [];
  const active = accounts.find(a => a.id === s.accountId);
  const [state, tone, dot] = active ? status(active) : [];
  const hero = usagePanel('gemini', {
    detail, adminUrl: data?.adminUrl, version: s.gateway?.version,
    refreshLabel: '刷新全部', busy: s.busy === 'bulk', disabled: s.busy,
    badges: active ? badge(active.tier?.toUpperCase(), 'info') + badge(state, tone, { dot }) +
      badge(`账号池 ${data.ready}/${accounts.length}`, 'muted', { title: '可调度账号 / 账号总数' }) : '',
    subtitle: active ? accountMeta(active.label, `${formatRelativeTime(active.observedAt)} · 可见时每 5 分钟同步`) : '',
    rail: switcher(accounts, s.accountId),
    alerts: warning(s.error) + (active ? quotaNotes(active) : '') + (s.message ? `<p class="agy-subtitle" role="status">${esc(s.message)}</p>` : ''),
    quota: active ? quota(s, active) : s.error ? '' : empty(data?.accounts ? '暂无账号，请前往控制台添加' : '正在读取 Gemini 账号…'),
    summary: active ? [['账号调用', count(active.requests)], ['失败次数', count(active.failures)],
      ['模型已验证', `${active.models.filter(m => m.state === 'verified').length}/${active.models.length}`]] : null,
    extra: detail && active ? accountDetails(active) : '',
  });
  return detail && active ? hero + modelSection(s, active) + gatewaySection(s) : hero;
}
