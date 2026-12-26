import { escapeHtml, formatDurationMinutes, formatPercent } from '../api.js';

export const countFormat = new Intl.NumberFormat('zh-CN');
const compactFormat = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const currencyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const chartTimeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const metrics = { requests: '请求', tokens: 'Token', standardCost: '费用', upstreamErrors: '上游错误' };

export function count(value) {
  return Number.isFinite(value) ? countFormat.format(value) : '—';
}

export function compactCount(value) {
  return value >= 100_000 ? compactFormat.format(value) : count(value);
}

export function cost(value) {
  if (!Number.isFinite(value)) return '—';
  return value > 0 && value < 0.01 ? '<$0.01' : currencyFormat.format(value);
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

function shortDate(date) {
  return date.slice(5).replace('-', '/');
}

function renderQuotaChart(win) {
  const { points, etaMinutes, burnPctPerHour, willExhaustBeforeReset, exhausted } = win;
  const label = win.label || (win.isWeekly ? '每周额度' : '5 小时额度');
  const period = win.isWeekly ? '最近 7 天' : '最近 24 小时';
  const start = points[0]?.t;
  const end = points.at(-1)?.t;
  const duration = Math.max(1, end - start);
  const x = (timestamp) => 42 + ((timestamp - start) / duration) * 442;
  const y = (percent) => 114 - Math.min(100, Math.max(0, percent));
  const path = points
    .map((point, index) => {
      const prev = points[index - 1];
      const isIdleToActive = index > 0 && prev.remainingPercent === 100 && point.remainingPercent < 100;
      const newWindow = index === 0 || (point.periodId !== prev.periodId && !isIdleToActive);
      return `${newWindow ? 'M' : 'L'}${x(point.t).toFixed(1)},${y(point.remainingPercent).toFixed(1)}`;
    })
    .join(' ');
  let eta = '等待同一额度周期内的采样';
  if (exhausted) eta = '当前周期额度已用尽';
  else if (etaMinutes === 0) eta = '预计耗尽时间已过，等待新采样';
  else if (willExhaustBeforeReset === true) eta = `按当前速率预计 ${formatDurationMinutes(etaMinutes)}后用尽，早于重置`;
  else if (willExhaustBeforeReset === false) eta = '按当前速率预计可用至重置';
  const rateText = Number.isFinite(burnPctPerHour)
    ? `每小时消耗 ${countFormat.format(Math.round(burnPctPerHour * 10) / 10)} 个百分点`
    : '';
  return `<article class="agy-pool agy-codex-trend">
    <div class="agy-pool-head"><span class="agy-pool-name">${escapeHtml(label)}</span><span class="agy-pool-models">${period}</span></div>
    <div class="agy-pool-body">
      ${
        points.length > 1
          ? `<svg class="agy-codex-quota-chart" viewBox="0 0 496 127" role="img" aria-label="${escapeHtml(label)}余量曲线">
              ${[100, 50, 0]
                .map(
                  (pct) => `<text x="34" y="${y(pct) + 4}" text-anchor="end">${pct}%</text>
                    <line x1="42" x2="484" y1="${y(pct)}" y2="${y(pct)}" />`
                )
                .join('')}
              <path d="${path}" fill="none" />
              <circle cx="${x(end)}" cy="${y(points.at(-1).remainingPercent)}" r="3" />
            </svg>
            <div class="agy-codex-chart-dates"><time datetime="${new Date(start).toISOString()}">${chartTimeFormat.format(start)}</time>
              <time datetime="${new Date(end).toISOString()}">${chartTimeFormat.format(end)}</time></div>`
          : '<div class="agy-subtitle">每 5 分钟采样一次，累积采样后显示余量曲线。</div>'
      }
      <div class="agy-codex-estimate">
        <strong class="${willExhaustBeforeReset === true ? 'agy-codex-error-count' : ''}">${eta}</strong>
        ${rateText ? `<span class="agy-subtitle">${rateText}</span>` : ''}
      </div>
    </div>
  </article>`;
}

export function renderQuotaHistorySection(data) {
  const windows = data?.quotaHistory?.windows;
  if (!windows?.length) return '';
  return `<section class="agy-card" aria-label="额度余量趋势">
    <div class="agy-head"><div><h3 class="agy-section-title">额度余量趋势</h3>
      <div class="agy-subtitle">预计可用时间按当前额度周期的消耗速率估算。</div></div></div>
    <div class="agy-grid">${windows.map(renderQuotaChart).join('')}</div>
  </section>`;
}

export function renderHistorySection(session) {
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
  const durationNote =
    Number.isFinite(averageDuration) && stats.totals.requests > 0
      ? ` · 请求平均耗时 ${(averageDuration / 1_000).toFixed(1)} 秒`
      : '';
  return `<section class="agy-card" aria-label="网关历史用量">
    <div class="agy-head">
      <div><h3 class="agy-section-title">近 14 天网关用量</h3>
        <div class="agy-subtitle">仅统计当前账号经 Sub2API 网关的请求 · 费用按网关标准价估算${durationNote}</div>
      </div>
      <div class="agy-seg" role="group" aria-label="切换历史指标">
        ${Object.entries(metrics)
          .map(
            ([key, label]) => `<button type="button" class="agy-seg-btn ${key === metric ? 'is-active' : ''}"
              aria-pressed="${key === metric}" data-action="sub2api-metric" data-value="${key}">${label}</button>`
          )
          .join('')}
      </div>
    </div>
    ${warning(session.data?.statsError)}
    ${
      stats
        ? `<div class="agy-kpi-grid">
            ${kpi('累计请求', compactCount(stats.totals.requests), '', count(stats.totals.requests))}
            ${kpi('累计 Token', compactCount(stats.totals.tokens), '', count(stats.totals.tokens))}
            ${kpi('累计费用', cost(stats.totals.standardCost))}
            ${kpi('上游错误', count(stats.totals.upstreamErrors))}
          </div>`
        : ''
    }
    ${
      history.length
        ? `<ol class="agy-codex-history" data-metric="${metric}" aria-label="每日${metrics[metric]}">
            ${history
              .map((day) => {
                const value = day[metric];
                const title = escapeHtml(`${day.date} · ${metrics[metric]} ${formatMetric(value)}`);
                const barHeight = (((value ?? 0) / max) * 100).toFixed(2);
                return `<li><button type="button" data-action="sub2api-day" data-value="${day.date}" aria-pressed="${day === selected}" title="${title}" aria-label="${title}">
                  <span class="agy-codex-bar-value">${escapeHtml(metric === 'standardCost' ? cost(value) : compactCount(value))}</span>
                  <span class="agy-codex-bar-track"><span class="agy-codex-bar ${value > 0 ? 'has-value' : ''}" style="height: ${barHeight}%"></span></span>
                  <span class="agy-codex-bar-date">${shortDate(day.date)}</span>
                </button></li>`;
              })
              .join('')}
          </ol><div class="agy-codex-history-axis" aria-hidden="true">
            ${[history[0], history[Math.floor((history.length - 1) / 2)], history.at(-1)]
              .filter((day, index, dates) => dates.indexOf(day) === index)
              .map(({ date }) => `<span>${shortDate(date)}</span>`)
              .join('')}
          </div><div class="agy-codex-readout" aria-live="polite">
            <time datetime="${selected.date}">${selected.date}</time>
            <span>请求 <strong>${count(selected.requests)}</strong></span>
            <span>Token <strong title="${count(selected.tokens)}">${compactCount(selected.tokens)}</strong></span>
            <span>费用 <strong>${escapeHtml(cost(selected.standardCost))}</strong></span>
            <span>上游错误 <strong>${count(selected.upstreamErrors)}</strong></span>
          </div>`
        : empty(session.loading ? '正在读取历史用量…' : '暂无历史用量记录')
    }
  </section>`;
}

export function renderModelsSection(session) {
  const { data, loading } = session;
  const ranking = data?.stats?.models || [];
  const models = data?.models || [];
  const hasCacheStats = ranking.some((model) => Number.isFinite(model.cacheHitRate));
  return `<section class="agy-card" aria-label="模型用量与配置">
    <h3 class="agy-section-title">模型用量</h3>
    <div class="agy-subtitle">当前账号近 14 天 · 按请求数排序 · 费用按网关标准价估算</div>
    ${
      ranking.length
        ? `<div class="agy-table-scroll"><table class="agy-codex-model-table">
            <thead><tr><th scope="col">模型</th><th scope="col">请求</th><th scope="col">Token</th><th scope="col">费用</th>
              ${hasCacheStats ? '<th scope="col" class="agy-codex-cache-col" title="输入 Token 中从缓存读取的比例">缓存命中</th>' : ''}
            </tr></thead>
            <tbody>${ranking
              .map((model) => {
                const cacheRate = Number.isFinite(model.cacheHitRate)
                  ? formatPercent(model.cacheHitRate).text
                  : '—';
                return `<tr><th scope="row">${escapeHtml(model.id)}
                  ${cacheRate !== '—' ? `<span class="agy-codex-cache-mobile">缓存命中 ${cacheRate}</span>` : ''}
                </th><td>${count(model.requests)}</td><td title="${count(model.tokens)}">${compactCount(model.tokens)}</td>
                  <td>${escapeHtml(cost(model.standardCost))}</td>
                  ${hasCacheStats ? `<td class="agy-codex-cache-col">${cacheRate}</td>` : ''}
                </tr>`;
              })
              .join('')}</tbody>
          </table></div>`
        : empty(loading ? '正在读取模型用量…' : '暂无模型用量记录')
    }
    <div class="agy-models-section">
      <button type="button" class="agy-btn" data-action="sub2api-models" aria-expanded="${Boolean(session.modelsOpen)}">
        ${session.modelsOpen ? '收起' : '查看'}配置模型${Number.isFinite(data?.modelCount) ? `（${count(data.modelCount)}）` : ''}
      </button>
      ${
        !session.modelsOpen
          ? ''
          : models.length
            ? `<div class="agy-models-grid">${models
                .map(
                  (model) => `<div class="agy-model-card">
                    <div class="agy-model-name" title="${escapeHtml(model.id)}">${escapeHtml(model.name)}</div>
                    ${model.name !== model.id ? `<span class="agy-subtitle">${escapeHtml(model.id)}</span>` : ''}
                  </div>`
                )
                .join('')}</div>`
            : empty(loading ? '正在读取账号模型…' : '暂无账号模型清单')
      }
    </div>
  </section>`;
}
