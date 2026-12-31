import { fold, foldButton } from '../ui/controls.js';
import { escapeHtml as esc, formatBytes, formatRelativeTime } from '../api.js';
import { badge } from '../ui/panel.js';
import { count, kpi, warning } from '../ui/metrics.js';

const clock = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
export const stamp = ms => ms ? clock.format(ms) : '—';
const latency = ms => Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} 秒` : '—';

export function modelSection(s, a) {
  const cards = a.models.map(m => {
    const state = m.eligible === false ? '不可调度' : m.state === 'verified' ? '已验证' :
      m.state === 'unverified' ? '未验证' : m.state || '未知';
    const tone = m.eligible === false ? 'warn' : m.state === 'verified' ? 'pro' : 'muted';
    const result = s.testResult;
    const showResult = result?.id === a.id && result.model === m.id;
    const disabled = s.busy || !m.canTest || !!s.data.error;
    const id = esc(m.id);
    const target = `gemini-confirm-${m.id}`;
    return `<div class="agy-model-card">
      <div class="agy-model-top"><div><strong>${id}</strong><p class="agy-subtitle">${badge(state, tone)}${m.checkedAt ? ` · ${stamp(m.checkedAt)}` : ''}</p></div>
      <button type="button" class="agy-btn" data-action="gemini-try" data-value="${id}" aria-controls="${esc(target)}" aria-expanded="${s.confirm === m.id}" ${disabled ? 'disabled' : ''}>测试</button></div>
      <p class="agy-subtitle">成功 ${count(m.successes)} · 失败 ${count(m.failures)} · 额度错误 ${count(m.quotaErrors)} · 重试 ${count(m.retries)}</p>
      ${showResult ? `<p class="agy-subtitle ${result.success ? '' : 'agy-subtitle-warn'}" role="status">上次测试：${esc(result.text)}</p>` : ''}
      ${fold(target, s.confirm === m.id, `<div class="gm-confirm" role="group" aria-label="确认模型测试">
        <p>将用 ${esc(a.label)} 向 ${id} 发起一次真实请求，会消耗额度。</p>
        <div class="agy-actions"><button type="button" class="agy-btn" data-action="gemini-cancel">取消</button>
        <button type="button" class="agy-btn agy-btn-primary" data-action="gemini-test" data-value="${id}" ${disabled ? 'disabled' : ''}>确认测试</button></div></div>`)}
    </div>`;
  });
  return `<section class="agy-card"><div class="agy-models-head"><h3 class="agy-section-title">模型验证</h3>
    ${foldButton({ target: 'gemini-model-list', action: 'gemini-models', expanded: !s.modelsClosed,
      label: `${a.models.length} 个模型` })}</div>
    <p class="agy-subtitle" role="status">${s.busy === `test:${a.id}` ? '正在测试，请稍候…' : '仅统计此账号的模型调用。未验证不代表不可用。'}</p>
    ${fold('gemini-model-list', !s.modelsClosed, `<div class="agy-models-grid">${cards.join('') || '暂无模型记录'}</div>`)}</section>`;
}

function recentStrip(recent) {
  if (!recent.length) return '';
  const latest = recent[0];
  const failed = recent.filter(r => r.status >= 400);
  const segments = [...recent].reverse().map(r =>
    `<i class="${r.status >= 400 ? 'is-failed' : ''}" title="${stamp(r.at)} · ${esc(r.model)} · ${r.status}"></i>`).join('');
  return `<div class="gm-recent"><div class="agy-model-top"><strong>最近 ${recent.length} 次请求</strong><span>${failed.length} 次失败 · 右侧最新</span></div>
    <div class="gm-segments" aria-hidden="true">${segments}</div>
    <p class="agy-subtitle">最近一次：${stamp(latest.at)} · ${esc(latest.model || '未知')} · ${latest.status} · ${latency(latest.durationMs)}</p>
    ${failed.length ? warning(`最近失败：${stamp(failed[0].at)} · ${failed[0].error || `HTTP ${failed[0].status}`}`) : ''}</div>`;
}

export function gatewaySection(s) {
  const g = s.stats;
  const c = g?.cache;
  const total = Number.isFinite(c?.hits) && Number.isFinite(c?.misses) && c.hits + c.misses;
  const hitRate = total ? `${(c.hits * 100 / total).toFixed(1)}%` : '—';
  const grid = g ? `<p class="agy-subtitle">${formatRelativeTime(g.fetchedAt)} · 额度不足自动切换${g.quotaFailover ? '已开' : '已关'} · 自动恢复${g.autoRecovery ? '已开' : '已关'}</p>
    <div class="agy-kpi-grid">
    ${kpi('网关请求', count(g.requests), `错误 ${count(g.errors)}`)}
    ${kpi('成功率', g.successRate === null ? '—' : `${g.successRate}%`, `进行中 ${count(g.active)} · 排队 ${count(g.queued)}`)}
    ${kpi('中位耗时', latency(g.p50Ms), `P95 ${latency(g.p95Ms)}`)}
    ${kpi('前缀缓存命中', c && !c.enabled ? '已关闭' : hitRate, c?.savedBytes != null ? `少传 ${formatBytes(c.savedBytes)}` : '')}
    </div>
    ${c ? `<p class="agy-subtitle">缓存命中 ${count(c.hits)} · 未命中 ${count(c.misses)} · 当前 ${count(c.entries)} 条</p>` : ''}
    ${recentStrip(g.recent)}` : '';
  return `<section class="agy-card"><h3 class="agy-section-title">整个网关 · 全部账号</h3>
    ${warning(s.statsError)}${grid || (!s.statsError ? '<p class="agy-subtitle">正在读取网关统计…</p>' : '')}
    </section>`;
}
