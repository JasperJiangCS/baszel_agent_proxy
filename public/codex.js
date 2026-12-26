import { escapeHtml, formatDurationMinutes, formatPercent, formatRelativeTime, formatResetTime, getBarColor } from './api.js';
import { ICONS, renderWakeupStatusHtml } from './views.js';

const terminalIcon = '<svg class="agy-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/></svg>';
const countFormat = new Intl.NumberFormat('zh-CN');
const compactFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const currencyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const chartTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const metrics = { requests: '请求', tokens: 'Token', standardCost: '费用', upstreamErrors: '上游错误' };

export function codexUsagePath({ accountId, detail, force }) {
  const path = force ? '/_agy/codex/refresh' : '/_agy/codex/usage';
  const query = new URLSearchParams();
  if (accountId) query.set('account', accountId);
  if (detail) query.set('detail', '1');
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

function count(value) {
  return Number.isFinite(value) ? countFormat.format(value) : '—';
}

function compactCount(value) {
  return value >= 100_000 ? compactFormat.format(value) : count(value);
}

function shortDate(date) {
  return date.slice(5).replace('-', '/');
}

function cost(value) {
  if (!Number.isFinite(value)) return '—';
  return value > 0 && value < 0.01 ? '<$0.01' : currencyFormat.format(value);
}

function planLabel(plan) {
  const names = { plus: 'Plus', pro: 'Pro', free: 'Free', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', go: 'Go' };
  return plan ? `ChatGPT ${Object.hasOwn(names, plan) ? names[plan] : plan}` : '';
}

function accountState(account) {
  if (!account) return { text: '等待账号同步', tone: 'muted', dot: 'off' };
  if (account.status === 'error') return { text: '账号异常', tone: 'danger', dot: 'danger', recovery: 'error' };
  if (Date.parse(account.expiresAt) <= Date.now()) return { text: '账号已到期', tone: 'warn', dot: 'warn' };
  if (account.status !== 'active') return { text: '未参与调度', tone: 'muted', dot: 'off' };
  for (const [date, text, recovery] of [
    [account.rateLimitUntil, '限流中', 'rate-limit'],
    [account.pausedUntil, '临时停调', 'temporary-pause'],
    [account.overloadUntil, '过载中', 'overload'],
  ]) {
    if (Date.parse(date) > Date.now()) return { text, date, tone: 'warn', dot: 'warn', recovery };
  }
  if (account.schedulable === false) return { text: '未参与调度', tone: 'muted', dot: 'off' };
  return { text: '可调度', tone: 'pro', dot: 'ok' };
}

function time(iso, text) {
  return `<time datetime="${escapeHtml(iso)}" title="${escapeHtml(new Date(iso).toLocaleString())}">${escapeHtml(text)}</time>`;
}

function cooldown(iso) {
  const minutes = Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
  return time(iso, `预计 ${formatDurationMinutes(minutes)}后结束`);
}

function renderAccounts(accounts, accountId) {
  if (!accounts || accounts.length < 2) return '';
  return `
    <div class="agy-profile-bar ${accounts.length > 3 ? 'is-scrollable' : ''}" role="group" aria-label="切换 Codex 账号">
      ${accounts.map((account) => {
        const selected = account.id === accountId;
        const status = accountState(account);
        const weekly = Number.isFinite(account.weeklyRemaining) ? formatPercent(account.weeklyRemaining / 100) : null;
        const age = Date.now() - Date.parse(account.weeklyFetchedAt);
        const stale = age > 10 * 60_000;
        const quotaHint = weekly
          ? ['7 天额度余量', account.weeklyFetchedAt && formatRelativeTime(account.weeklyFetchedAt)].filter(Boolean).join(' · ')
          : '7 天额度等待采样';
        return `<button type="button" class="agy-profile-tab ${selected ? 'is-active' : ''}" aria-pressed="${selected}"
          data-action="select-codex-account" data-value="${escapeHtml(account.id)}" title="${escapeHtml(account.email || account.name)}">
          <span class="agy-profile-tab-top">
            <span class="agy-profile-tab-left"><span class="agy-dot agy-dot-${status.dot}" aria-hidden="true"></span>
              <span class="agy-profile-tab-label">${escapeHtml(account.name)}</span></span>
            <span class="agy-profile-tab-pct" ${weekly && !stale ? `style="color: ${getBarColor(weekly.pct)}"` : ''} title="${escapeHtml(quotaHint)}">${weekly?.text ?? '—'}${stale ? ' *' : ''}</span>
          </span>
          <span class="agy-profile-tab-sub">${escapeHtml([account.email || planLabel(account.plan), status.text].filter(Boolean).join(' · '))}</span>
        </button>`;
      }).join('')}
    </div>`;
}

function empty(text) {
  return `<p class="agy-empty" role="status">${escapeHtml(text)}</p>`;
}

function warning(text) {
  return text ? `<p class="agy-subtitle agy-subtitle-warn" role="status">${escapeHtml(text)}</p>` : '';
}

function isCodexWindowPending(window, fetchedAt, wakeup = null) {
  if (!window || window.usedPercent !== 0) return false;
  const fullWindowMs = window.id === '5h' ? 5 * 60 * 60_000 : 7 * 24 * 60 * 60_000;
  const fetchedMs = Date.parse(fetchedAt);
  const refMs = Number.isFinite(fetchedMs) ? fetchedMs : Date.now();
  const resetMs = Date.parse(window.resetAt);
  if (!Number.isFinite(resetMs) || resetMs <= 0) return true;
  if (wakeup?.lastStatus === 'ok' && wakeup?.lastAt) {
    const wakeMs = Date.parse(wakeup.lastAt);
    if (
      Number.isFinite(wakeMs) &&
      wakeMs <= refMs + 5_000 &&
      refMs - wakeMs < 5 * 60_000 &&
      resetMs > refMs &&
      resetMs <= wakeMs + fullWindowMs + 5_000
    ) {
      return false;
    }
  }
  return resetMs - refMs >= fullWindowMs - 2 * 60_000;
}

function renderQuota(session) {
  const { accounts, data, loading, error } = session;
  if (!data?.windows) {
    if (loading) return empty('正在读取 Codex 额度…');
    if (error) return '';
    return empty(accounts?.length === 0 ? 'Sub2API 中没有 OpenAI OAuth 账号' : '等待 Codex 额度同步');
  }
  return `<div class="agy-grid">${data.windows.map((window) => {
    const label = window.id === '5h' ? '5 小时额度' : '7 天额度';
    const remaining = Number.isFinite(window.usedPercent) ? formatPercent(1 - window.usedPercent / 100) : null;
    const resetMs = Date.parse(window.resetAt);
    const resetPending = remaining?.pct === 100 && isCodexWindowPending(window, data.fetchedAt, data.wakeup);
    const resetText = resetPending ? '满额待用 · 尚未开始计时'
      : resetMs <= Date.now() ? '已到重置时间 · 等待同步'
        : formatResetTime(window.resetAt, remaining?.pct);
    const color = remaining && getBarColor(remaining.pct);
    const pred = data.quotaPredictions?.[window.id];
    let etaHtml = '';
    if (pred && (pred.exhausted || pred.willExhaustBeforeReset === true)) {
      const etaLabel = pred.exhausted ? '当前周期已耗尽'
        : pred.etaMinutes === 0 ? '即将耗尽'
          : `预计 ${formatDurationMinutes(pred.etaMinutes)}后用尽（早于重置）`;
      const cls = pred.exhausted || pred.etaMinutes <= 60 ? 'is-danger' : 'is-warn';
      etaHtml = `<span class="agy-eta-inline ${cls}">${escapeHtml(etaLabel)}</span>`;
    }
    return `<div class="agy-pool">
      <div class="agy-pool-head"><span class="agy-pool-name">${label}</span>
        <span class="agy-pool-models">${remaining ? `已用 ${formatPercent(window.usedPercent / 100).text}` : '暂无额度数据'}</span>
      </div>
      <div class="agy-pool-body">
        ${remaining ? `<div class="agy-bucket">
          <div class="agy-bucket-top"><span class="agy-bucket-label">剩余</span>
            <span class="agy-bucket-pct" style="color: ${color}">${remaining.text}</span>
          </div>
          <div class="agy-track" role="meter" aria-label="${label}余量" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${remaining.pct.toFixed(1)}">
            <div class="agy-fill" style="width: ${remaining.pct}%; background: ${color}"></div>
          </div>
          <div class="agy-bucket-reset"><span>${window.resetAt && !resetPending ? time(window.resetAt, resetText) : resetText}</span>${etaHtml}</div>
        </div>` : '<span class="agy-bucket-reset">等待 Sub2API 返回额度</span>'}
      </div>
    </div>`;
  }).join('')}</div>`;
}

function renderTitle(session, account, detail) {
  const status = accountState(account);
  const heading = `${terminalIcon}<span>${detail ? 'Codex 控制面板' : 'Codex'}</span>`;
  return `
    <div class="agy-title-wrap">
      <div class="agy-title-row">
        <h2 class="agy-title">${detail ? heading : `<a class="agy-title agy-codex-link" href="/#codex" data-action="open-codex-detail">${heading}</a>`}</h2>
        ${account?.plan ? `<span class="agy-badge agy-badge-info">${escapeHtml(planLabel(account.plan))}</span>` : ''}
        ${account ? `<span class="agy-badge agy-badge-${status.tone}"><span class="agy-dot agy-dot-${status.dot}" aria-hidden="true"></span>${status.text}</span>` : ''}
      </div>
      <div class="agy-subtitle">${account ? escapeHtml(account.name) + ' · ' : ''}Sub2API · 每 5 分钟同步${session.data?.fetchedAt ? ` · ${time(session.data.fetchedAt, formatRelativeTime(session.data.fetchedAt))}` : ''}
        ${session.data?.stale ? ' · 显示上次读取的额度' : ''}</div>
      ${account?.email ? `<div class="agy-codex-email">${escapeHtml(account.email)}</div>` : ''}
    </div>`;
}

function refreshButton(loading) {
  return `<button type="button" class="agy-btn" data-action="refresh-codex" ${loading ? 'disabled' : ''}>
    ${ICONS.refresh(loading)}<span>${loading ? '读取中…' : '刷新'}</span></button>`;
}

function wakeupButton(session, account) {
  if (!session.admin || !account || session.error || session.data?.error) return '';
  const windows = session.data?.windows;
  const hasPending = Array.isArray(windows) && windows.some((w) => isCodexWindowPending(w, session.data?.fetchedAt, session.data?.wakeup));
  const waking = Boolean(session.waking);
  const disabled = waking || session.loading || session.saving;
  return `<button type="button" class="agy-btn${hasPending ? ' agy-pool-ping-btn is-highlight' : ''}"
    data-action="codex-wakeup" title="${escapeHtml(
      hasPending ? '发送一次轻量请求以激活重置计时（不返回内容）' : '发送一次轻量测试请求验证可用性（不返回内容）'
    )}" ${disabled ? 'disabled' : ''}>${waking ? '请求中…' : hasPending ? '激活计时' : '触发请求'}</button>`;
}

function renderCodexAutoWeekly(session) {
  if (!session.admin) return '';
  const enabled = session.data?.wakeupConfig?.enabled ?? true;
  const busy = session.saving || session.waking;
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">周额度刷新自动激活</h3>
      <p class="agy-subtitle">仅当 5h 与 7 天额度均为 100% 且尚未开始计时时，随机延迟 2–15 分钟发起 1 次轻量请求激活计时（同账号每周最多自动 1 次，不返回内容）。</p>
    </div>
    <button type="button" role="switch" class="agy-switch" id="agy-codex-auto-weekly-toggle"
      data-action="codex-auto-weekly-toggle" aria-checked="${enabled ? 'true' : 'false'}"
      aria-label="Codex 周额度刷新自动激活开关" ${busy ? 'disabled' : ''}>
      <span class="agy-switch-thumb"></span>
    </button>
  </div>`;
}

function kpi(label, value, sub = '', title = value) {
  return `<div class="agy-kpi-box"><span class="agy-kpi-label">${label}</span>
    <span class="agy-kpi-val" title="${escapeHtml(title)}">${escapeHtml(value)}</span>${sub ? `<span class="agy-kpi-sub">${escapeHtml(sub)}</span>` : ''}</div>`;
}

function renderGlance(today) {
  const errors = today?.upstreamErrors ?? 0;
  const items = [
    ['今日请求', compactCount(today?.requests), count(today?.requests), errors > 0 ? `${count(errors)} 次上游错误` : ''],
    ['今日 Token', compactCount(today?.tokens), count(today?.tokens)],
    ['今日费用', cost(today?.standardCost), '按 Sub2API 网关标准价估算'],
  ];
  return `<a class="agy-glance-wrap agy-codex-glance" href="/#codex" data-action="open-codex-detail">
    <div class="agy-glance-grid">${items.map(([label, value, title, note]) => `<div class="agy-glance-item">
      <span class="agy-glance-label">${label}</span><span class="agy-glance-val" title="${escapeHtml(title)}">${escapeHtml(value)}</span>
      ${note ? `<span class="agy-codex-error-count">${note}</span>` : ''}
    </div>`).join('')}</div>
    <div class="agy-glance-foot"><span>当前账号经 Sub2API 网关的用量</span><span>进入控制面板 →</span></div>
  </a>`;
}

function renderHistory(session) {
  const stats = session.data?.stats;
  const metric = Object.hasOwn(metrics, session.metric) ? session.metric : 'requests';
  let history = stats?.history || [];
  const end = Date.parse(stats?.todayDate);
  if (history.length && Number.isFinite(end)) {
    const byDate = new Map(history.map((day) => [day.date, day]));
    history = Array.from({ length: 14 }, (_, index) => {
      const date = new Date(end - (13 - index) * 86_400_000).toISOString().slice(0, 10);
      return byDate.get(date) || { date, requests: 0, tokens: 0, standardCost: 0, upstreamErrors: 0 };
    });
  }
  const selected = history.find(({ date }) => date === session.selectedDay) || history.at(-1);
  const max = Math.max(0, ...history.map((day) => day[metric] ?? 0)) || 1;
  const formatMetric = metric === 'standardCost' ? cost : count;
  const averageDuration = stats?.totals.averageDurationMs;
  const durationNote = Number.isFinite(averageDuration) && stats.totals.requests > 0
    ? ` · 请求平均耗时 ${(averageDuration / 1_000).toFixed(1)} 秒` : '';
  return `<section class="agy-card" aria-label="网关历史用量">
    <div class="agy-head">
      <div><h3 class="agy-section-title">近 14 天网关用量</h3>
        <div class="agy-subtitle">仅统计当前账号经 Sub2API 网关的请求 · 费用按网关标准价估算${durationNote}</div>
      </div>
      <div class="agy-seg" role="group" aria-label="切换历史指标">
        ${Object.entries(metrics).map(([key, label]) => `<button type="button" class="agy-seg-btn ${key === metric ? 'is-active' : ''}"
          aria-pressed="${key === metric}" data-action="codex-metric" data-value="${key}">${label}</button>`).join('')}
      </div>
    </div>
    ${warning(session.data?.statsError)}
    ${stats ? `<div class="agy-kpi-grid">
      ${kpi('累计请求', compactCount(stats.totals.requests), '', count(stats.totals.requests))}
      ${kpi('累计 Token', compactCount(stats.totals.tokens), '', count(stats.totals.tokens))}
      ${kpi('累计费用', cost(stats.totals.standardCost))}
      ${kpi('上游错误', count(stats.totals.upstreamErrors))}
    </div>` : ''}
    ${history.length ? `<ol class="agy-codex-history" data-metric="${metric}" aria-label="每日${metrics[metric]}">
      ${history.map((day) => {
        const value = day[metric];
        const title = escapeHtml(`${day.date} · ${metrics[metric]} ${formatMetric(value)}`);
        const barHeight = ((value ?? 0) / max * 100).toFixed(2);
        return `<li><button type="button" data-action="codex-day" data-value="${day.date}" aria-pressed="${day === selected}" title="${title}" aria-label="${title}">
          <span class="agy-codex-bar-value">${escapeHtml(metric === 'standardCost' ? cost(value) : compactCount(value))}</span>
          <span class="agy-codex-bar-track"><span class="agy-codex-bar ${value > 0 ? 'has-value' : ''}" style="height: ${barHeight}%"></span></span>
          <span class="agy-codex-bar-date">${shortDate(day.date)}</span>
        </button></li>`;
      }).join('')}
    </ol><div class="agy-codex-history-axis" aria-hidden="true">
      ${[history[0], history[Math.floor((history.length - 1) / 2)], history.at(-1)]
        .filter((day, index, dates) => dates.indexOf(day) === index)
        .map(({ date }) => `<span>${shortDate(date)}</span>`).join('')}
    </div><div class="agy-codex-readout" aria-live="polite">
      <time datetime="${selected.date}">${selected.date}</time>
      <span>请求 <strong>${count(selected.requests)}</strong></span>
      <span>Token <strong title="${count(selected.tokens)}">${compactCount(selected.tokens)}</strong></span>
      <span>费用 <strong>${escapeHtml(cost(selected.standardCost))}</strong></span>
      <span>上游错误 <strong>${count(selected.upstreamErrors)}</strong></span>
    </div>` : empty(session.loading ? '正在读取历史用量…' : '暂无历史用量记录')}
  </section>`;
}

function renderModels(session) {
  const { data, loading } = session;
  const ranking = data?.stats?.models || [];
  const models = data?.models || [];
  const hasCacheStats = ranking.some((model) => Number.isFinite(model.cacheHitRate));
  return `<section class="agy-card" aria-label="模型用量与配置">
    <h3 class="agy-section-title">模型用量</h3>
    <div class="agy-subtitle">当前账号近 14 天 · 按请求数排序 · 费用按网关标准价估算</div>
    ${ranking.length ? `<div class="agy-table-scroll"><table class="agy-codex-model-table">
      <thead><tr><th scope="col">模型</th><th scope="col">请求</th><th scope="col">Token</th><th scope="col">费用</th>
        ${hasCacheStats ? '<th scope="col" class="agy-codex-cache-col" title="输入 Token 中从缓存读取的比例">缓存命中</th>' : ''}
      </tr></thead>
      <tbody>${ranking.map((model) => {
        const cacheRate = Number.isFinite(model.cacheHitRate) ? formatPercent(model.cacheHitRate).text : '—';
        return `<tr><th scope="row">${escapeHtml(model.id)}
          ${cacheRate !== '—' ? `<span class="agy-codex-cache-mobile">缓存命中 ${cacheRate}</span>` : ''}
        </th><td>${count(model.requests)}</td><td title="${count(model.tokens)}">${compactCount(model.tokens)}</td>
          <td>${escapeHtml(cost(model.standardCost))}</td>
          ${hasCacheStats ? `<td class="agy-codex-cache-col">${cacheRate}</td>` : ''}
        </tr>`;
      }).join('')}</tbody>
    </table></div>` : empty(loading ? '正在读取模型用量…' : '暂无模型用量记录')}
    <div class="agy-models-section">
      <button type="button" class="agy-btn" data-action="codex-models" aria-expanded="${Boolean(session.modelsOpen)}">
        ${session.modelsOpen ? '收起' : '查看'}配置模型${Number.isFinite(data?.modelCount) ? `（${count(data.modelCount)}）` : ''}
      </button>
      ${!session.modelsOpen ? '' : models.length ? `<div class="agy-models-grid">${models.map((model) => `<div class="agy-model-card">
        <div class="agy-model-name" title="${escapeHtml(model.id)}">${escapeHtml(model.name)}</div>
        ${model.name !== model.id ? `<span class="agy-subtitle">${escapeHtml(model.id)}</span>` : ''}
      </div>`).join('')}</div>` : empty(loading ? '正在读取账号模型…' : '暂无账号模型清单')}
    </div>
  </section>`;
}

function renderQuotaChart(window) {
  const { points, etaMinutes, burnPctPerHour, willExhaustBeforeReset, exhausted } = window;
  const label = window.id === '5h' ? '5 小时额度' : '7 天额度';
  const period = window.id === '5h' ? '最近 24 小时' : '最近 7 天';
  const start = points[0]?.t;
  const end = points.at(-1)?.t;
  const duration = Math.max(1, end - start);
  const x = (timestamp) => 42 + (timestamp - start) / duration * 442;
  const y = (percent) => 114 - Math.min(100, Math.max(0, percent));
  const path = points.map((point, index) => {
    const prev = points[index - 1];
    const isIdleToActive = index > 0 && prev.remainingPercent === 100 && point.remainingPercent < 100;
    const newWindow = index === 0 || (point.periodId !== prev.periodId && !isIdleToActive);
    return `${newWindow ? 'M' : 'L'}${x(point.t).toFixed(1)},${y(point.remainingPercent).toFixed(1)}`;
  }).join(' ');
  let eta = '等待同一额度周期内的采样';
  if (exhausted) eta = '当前周期额度已用尽';
  else if (etaMinutes === 0) eta = '预计耗尽时间已过，等待新采样';
  else if (willExhaustBeforeReset === true) eta = `按当前速率预计 ${formatDurationMinutes(etaMinutes)}后用尽，早于重置`;
  else if (willExhaustBeforeReset === false) eta = '按当前速率预计可用至重置';
  const rateText = Number.isFinite(burnPctPerHour)
    ? `每小时消耗 ${countFormat.format(Math.round(burnPctPerHour * 10) / 10)} 个百分点` : '';
  return `<article class="agy-pool agy-codex-trend">
    <div class="agy-pool-head"><span class="agy-pool-name">${label}</span><span class="agy-pool-models">${period}</span></div>
    <div class="agy-pool-body">
      ${points.length > 1 ? `<svg class="agy-codex-quota-chart" viewBox="0 0 496 127" role="img" aria-label="${label}余量曲线">
        ${[100, 50, 0].map((pct) => `<text x="34" y="${y(pct) + 4}" text-anchor="end">${pct}%</text>
          <line x1="42" x2="484" y1="${y(pct)}" y2="${y(pct)}" />`).join('')}
        <path d="${path}" fill="none" />
        <circle cx="${x(end)}" cy="${y(points.at(-1).remainingPercent)}" r="3" />
      </svg>
      <div class="agy-codex-chart-dates"><time datetime="${new Date(start).toISOString()}">${chartTimeFormat.format(start)}</time>
        <time datetime="${new Date(end).toISOString()}">${chartTimeFormat.format(end)}</time></div>`
    : '<div class="agy-subtitle">每 5 分钟采样一次，累积采样后显示余量曲线。</div>'}
      <div class="agy-codex-estimate">
        <strong class="${willExhaustBeforeReset === true ? 'agy-codex-error-count' : ''}">${eta}</strong>
        ${rateText ? `<span class="agy-subtitle">${rateText}</span>` : ''}
      </div>
    </div>
  </article>`;
}

function renderQuotaHistory(data) {
  const windows = data?.quotaHistory?.windows;
  if (!windows?.length) return '';
  return `<section class="agy-card" aria-label="额度余量趋势">
    <div class="agy-head"><div><h3 class="agy-section-title">额度余量趋势</h3>
      <div class="agy-subtitle">预计可用时间按当前额度周期的消耗速率估算。</div></div></div>
    <div class="agy-grid">${windows.map(renderQuotaChart).join('')}</div>
  </section>`;
}

function renderReset(session) {
  const { resetCredits: credits, resetPending, resetPendingReason, error, listError } = session.data || {};
  if (!session.admin || (!(credits > 0) && !resetPending)) return '';
  const busy = session.saving || session.loading || error || listError;
  const confirm = credits > 0 && session.resetExpectedCredits === credits;
  const isUnknown = resetPending && resetPendingReason === 'unknown';
  const confirmAck = isUnknown && session.confirmResetAck === session.accountId;
  const pendingNotice = {
    'in-flight': '正在提交重置，请等待结果。',
    unknown: confirmAck
      ? '确认已在 Sub2API 核对过上次重置结果？解除后将重新开放此账号的额度重置按钮。'
      : '上次重置结果未知，已暂停此账号在 Beszel 中的重置。请在 Sub2API 核对。',
    unavailable: '无法读取重置记录，已暂停重置。',
  };
  const description = resetPending ? (pendingNotice[resetPendingReason] || '上次重置已确认，正在等待剩余次数同步。')
    : confirm ? `将消耗 1 次重置次数（剩余 ${count(credits)} 次），立即恢复额度。`
      : `剩余 ${count(credits)} 次重置次数，可立即重置当前额度窗口。`;
  const checkLink = isUnknown ? adminLink(session.data.adminUrl, '前往 Sub2API 核对 ↗') : '';
  const ackButtons = isUnknown
    ? (confirmAck
      ? `<button type="button" class="agy-btn agy-btn-primary" data-action="codex-reset-ack-confirm" ${busy ? 'disabled' : ''}>确认解除</button>
         <button type="button" class="agy-btn" data-action="codex-reset-ack-cancel" ${busy ? 'disabled' : ''}>取消</button>`
      : `${checkLink}<button type="button" class="agy-btn" data-action="codex-reset-ack-ask" ${busy ? 'disabled' : ''}>我已核对，解除暂停</button>`)
    : checkLink;
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">额度重置</h3>
      <p class="agy-subtitle">${description}</p></div>
    ${resetPending ? (ackButtons ? `<div class="agy-actions">${ackButtons}</div>` : '') : `<div class="agy-actions">
      ${confirm ? `<button type="button" class="agy-btn agy-btn-primary" data-action="codex-reset-confirm" ${busy ? 'disabled' : ''}>确认重置</button>
      <button type="button" class="agy-btn" data-action="codex-reset-cancel" ${busy ? 'disabled' : ''}>取消</button>`
    : `<button type="button" class="agy-btn agy-btn-primary" data-action="codex-reset-ask" ${busy ? 'disabled' : ''}>重置额度</button>`}
    </div>`}
  </div>`;
}

function renderScheduling(session, account) {
  const status = accountState(account);
  const recovery = status.recovery;
  const busy = session.saving || session.loading || session.data?.listError || !session.data;
  const canSchedule = session.admin && typeof account.schedulable === 'boolean';
  const activeBlocks = account.status === 'error' ? [
    [account.rateLimitUntil, '限流中'], [account.pausedUntil, '临时停调'], [account.overloadUntil, '过载中'],
  ].filter(([date]) => Date.parse(date) > Date.now()) : [];
  const errorLink = account.status === 'error' && !account.errorMessage
    ? adminLink(session.data?.adminUrl, '查看异常原因 ↗') : '';
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">请求调度</h3>
      <p class="agy-subtitle">并发上限 ${count(account.concurrency)} · ${status.text}${status.date ? ' · ' + cooldown(status.date) : ''}</p>
      ${account.status === 'error'
        ? warning(account.errorMessage || (errorLink ? 'Sub2API 可查看具体错误。' : '请在 Sub2API 查看具体错误。')) : ''}
      ${activeBlocks.map(([date, label]) => `<p class="agy-subtitle">${label} · ${cooldown(date)}</p>`).join('')}
      ${session.admin ? '<p class="agy-subtitle">暂停后，Sub2API 将停止向此账号分配新请求。</p>' : ''}
      ${session.admin && recovery ? '<p class="agy-subtitle">恢复操作会清除网关记录的异常、限流、过载和临时停调状态。</p>' : ''}
    </div>
    ${session.admin || errorLink ? `<div class="agy-actions">
      ${session.admin && recovery ? `<button type="button" class="agy-btn agy-btn-primary" data-action="codex-recover" data-value="${recovery}"
        ${busy ? 'disabled' : ''}>恢复账号状态</button>` : ''}
      ${canSchedule ? `<button type="button" class="agy-btn" data-action="codex-scheduling" ${busy ? 'disabled' : ''}>
        ${account.schedulable ? '暂停接收新请求' : '恢复接收新请求'}</button>` : ''}
      ${errorLink}
    </div>` : ''}
  </div>`;
}

function adminLink(raw, label = '打开 Sub2API ↗') {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password ||
      /^(localhost\.?|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)) return '';
    return `<a class="agy-btn" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
  } catch {
    return '';
  }
}

export function renderCodexHtml(session, { detail = false } = {}) {
  const { accounts, accountId, data, loading, error } = session;
  const account = accounts?.find((entry) => entry.id === accountId);
  const title = renderTitle(session, account, detail);
  const wakeBtn = wakeupButton(session, account);
  const refresh = refreshButton(loading || session.saving || session.waking);
  const back = '<a class="agy-btn" href="/" data-action="close-codex-detail">← 返回概览</a>';
  const details = '<a class="agy-btn agy-btn-primary agy-btn-detail" href="/#codex" data-action="open-codex-detail">详情 <span aria-hidden="true">›</span></a>';
  const head = detail ? `<div class="agy-detail-topbar">${back}<div class="agy-actions">${adminLink(data?.adminUrl)}${wakeBtn}${refresh}</div></div>`
    : `<div class="agy-head">${title}<div class="agy-actions">${wakeBtn}${refresh}${details}</div></div>`;
  const credits = data?.credits;
  const creditValue = credits?.unlimited ? '不限量' : credits?.balance ?? (credits?.hasCredits === false ? '无可用余额' : '—');
  const wakeupStatus = data?.wakeup?.lastStatus
    ? `<div class="agy-codex-wakeup-wrap">${renderWakeupStatusHtml(data.wakeup)}</div>`
    : '';
  const hero = `<section class="agy-card" aria-label="${detail ? 'Codex 控制面板' : 'Codex 额度'}">
    ${head}
    ${renderAccounts(accounts, accountId)}
    ${detail ? title : ''}
    ${warning(data?.listError)}${warning(error)}${warning(data?.todayError)}${warning(data?.modelsError)}
    ${renderQuota(session)}
    ${wakeupStatus}
    ${detail && account ? `<div class="agy-kpi-grid">
      ${kpi('今日请求', compactCount(data?.today?.requests), `上游错误 ${count(data?.today?.upstreamErrors)}`, count(data?.today?.requests))}
      ${kpi('今日 Token', compactCount(data?.today?.tokens), '当前账号 · 经 Sub2API 网关', count(data?.today?.tokens))}
      ${kpi('今日费用', cost(data?.today?.standardCost), '按网关标准价估算')}
      ${kpi('Codex Credits', creditValue, `额度重置次数 ${count(data?.resetCredits)}`)}
    </div>` : ''}
    ${detail && account ? renderReset(session) : ''}
    ${detail && account ? renderScheduling(session, account) : ''}
    ${detail && account ? renderCodexAutoWeekly(session) : ''}
    ${detail ? '' : renderGlance(data?.today)}
  </section>`;
  return detail && account ? hero + renderQuotaHistory(data) + renderHistory(session) + renderModels(session) : hero;
}
