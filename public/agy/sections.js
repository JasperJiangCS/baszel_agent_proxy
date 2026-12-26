import {
  escapeHtml,
  extractLivePctMap,
  formatBytes,
  formatChartAxisTime,
  formatRelativeTime,
} from '../api.js';
import {
  buildGroupedModelOptions,
  buildModelItems,
  getAgentStatusBadge,
  inferPlanBadge,
} from '../models.js';

function buildLineAndAreaPaths(pts, toX, toY, plotBottomY) {
  if (!pts.length) return { lineD: '', areaD: '', lastPt: null };
  if (pts.length === 1) {
    return { lineD: '', areaD: '', lastPt: { x: toX(pts[0].t), y: toY(pts[0].pct), pct: pts[0].pct } };
  }
  const coords = pts.map((p) => ({ x: toX(p.t), y: toY(p.pct), pct: p.pct }));
  const lineD = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const first = coords[0];
  const last = coords[coords.length - 1];
  const areaD = `${lineD} L${last.x.toFixed(1)},${plotBottomY.toFixed(1)} L${first.x.toFixed(1)},${plotBottomY.toFixed(1)} Z`;
  return { lineD, areaD, lastPt: last };
}

export function renderChartSection(state, data, renderPoolCards) {
  if (data?.status === 'unauthenticated' || data?.status === 'ineligible') {
    return `<section class="agy-card" aria-label="账号状态引导">
      ${renderPoolCards(data, null, { showBurnRate: false, isLoading: state.isLoading })}
    </section>`;
  }

  const history = state.detailsData?.history;
  const rawSeries = state.chartRange === '7d' ? history?.series7d || [] : history?.series24h || [];
  const gField = state.chartWindow === 'weekly' ? 'gw' : 'g5h';
  const tField = state.chartWindow === 'weekly' ? 'tw' : 't5h';

  const gPoints = [];
  const tPoints = [];
  for (const s of rawSeries) {
    if (typeof s?.[gField] === 'number') gPoints.push({ t: s.t, pct: Math.max(0, Math.min(100, s[gField] * 100)) });
    if (typeof s?.[tField] === 'number') tPoints.push({ t: s.t, pct: Math.max(0, Math.min(100, s[tField] * 100)) });
  }

  const sampleCount =
    state.chartRange === '7d'
      ? history?.sampleCount7d ?? rawSeries.length
      : history?.sampleCount24h ?? rawSeries.length;

  const W = 460;
  const H = 176;
  const padL = 38;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const plotBottomY = padT + plotH;

  const allTs = [...gPoints.map((p) => p.t), ...tPoints.map((p) => p.t)];
  const now = Date.now();
  let minT = allTs.length ? Math.min(...allTs) : now - (state.chartRange === '7d' ? 7 * 86400_000 : 86400_000);
  const maxT = allTs.length ? Math.max(...allTs) : now;
  if (maxT <= minT) minT = maxT - 3600_000;
  const spanMs = maxT - minT;

  const toX = (t) => padL + ((t - minT) / spanMs) * plotW;
  const toY = (pct) => padT + ((100 - pct) / 100) * plotH;

  const gPaths = buildLineAndAreaPaths(gPoints, toX, toY, plotBottomY);
  const tPaths = buildLineAndAreaPaths(tPoints, toX, toY, plotBottomY);

  const gridLinesHtml = [100, 75, 50, 25, 0]
    .map((val) => {
      const y = toY(val).toFixed(1);
      const showLabel = val === 100 || val === 50 || val === 0;
      return `
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--border)" stroke-opacity="0.7" stroke-dasharray="${
          val === 0 ? 'none' : '3 3'
        }" stroke-width="1" />
        ${showLabel ? `<text x="${padL - 6}" y="${Number(y) + 4}" text-anchor="end" font-size="11.5" fill="var(--muted-foreground)">${val}%</text>` : ''}
      `;
    })
    .join('');

  const xLabelsHtml = [0, 0.333, 0.666, 1]
    .map((f, idx, arr) => {
      const ts = minT + spanMs * f;
      const anchor = idx === 0 ? 'start' : idx === arr.length - 1 ? 'end' : 'middle';
      return `<text x="${(padL + plotW * f).toFixed(1)}" y="${H - 7}" text-anchor="${anchor}" font-size="11.5" fill="var(--muted-foreground)">${escapeHtml(
        formatChartAxisTime(ts, state.chartRange, spanMs)
      )}</text>`;
    })
    .join('');

  const currentBuckets = extractLivePctMap(data?.groups);
  const liveGPct = currentBuckets[`gemini-${state.chartWindow}`];
  const liveTPct = currentBuckets[`3p-${state.chartWindow}`];
  const gLatestText =
    liveGPct !== undefined ? `${liveGPct.toFixed(1)}%` : gPaths.lastPt ? `${gPaths.lastPt.pct.toFixed(1)}%` : '--';
  const tLatestText =
    liveTPct !== undefined ? `${liveTPct.toFixed(1)}%` : tPaths.lastPt ? `${tPaths.lastPt.pct.toFixed(1)}%` : '--';

  const coldStartNote =
    rawSeries.length < 2
      ? `<div class="agy-chart-note">已记录 ${sampleCount} 个采样点，约需 2 个及以上采样点（间隔 ≥5 分钟）即可绘制连续燃尽曲线与速率预测。</div>`
      : '';
  const profileDesc = [data?.label || '当前账号', data?.accountEmail].filter(Boolean).join(' · ');

  return `
    <section class="agy-card" aria-label="配额燃尽曲线与预测">
      <div class="agy-head">
        <div class="agy-title-wrap">
          <h3 class="agy-section-title">配额燃尽曲线与耗尽预测</h3>
          <div class="agy-subtitle">${escapeHtml(`基于每 5 分钟本地采样（零额外 API 请求 · ${profileDesc}）`)}</div>
        </div>
        <div class="agy-chart-controls">
          <div class="agy-seg" role="tablist" aria-label="额度窗口">
            <button type="button" role="tab" aria-selected="${state.chartWindow === '5h' ? 'true' : 'false'}" class="agy-seg-btn ${state.chartWindow === '5h' ? 'is-active' : ''}" data-action="set-chart-window" data-value="5h">5h 额度</button>
            <button type="button" role="tab" aria-selected="${state.chartWindow === 'weekly' ? 'true' : 'false'}" class="agy-seg-btn ${state.chartWindow === 'weekly' ? 'is-active' : ''}" data-action="set-chart-window" data-value="weekly">每周额度</button>
          </div>
          <div class="agy-seg" role="tablist" aria-label="时间跨度">
            <button type="button" role="tab" aria-selected="${state.chartRange === '24h' ? 'true' : 'false'}" class="agy-seg-btn ${state.chartRange === '24h' ? 'is-active' : ''}" data-action="set-chart-range" data-value="24h">24 小时</button>
            <button type="button" role="tab" aria-selected="${state.chartRange === '7d' ? 'true' : 'false'}" class="agy-seg-btn ${state.chartRange === '7d' ? 'is-active' : ''}" data-action="set-chart-range" data-value="7d">7 天</button>
          </div>
        </div>
      </div>
      <div class="agy-chart-box">
        <svg class="agy-chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Antigravity 配额燃尽趋势图">
          <defs>
            <linearGradient id="agy-grad-gemini" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--chart-2, #2eb88a)" stop-opacity="0.28" />
              <stop offset="100%" stop-color="var(--chart-2, #2eb88a)" stop-opacity="0.02" />
            </linearGradient>
            <linearGradient id="agy-grad-3p" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="var(--chart-1, #2662d9)" stop-opacity="0.22" />
              <stop offset="100%" stop-color="var(--chart-1, #2662d9)" stop-opacity="0.02" />
            </linearGradient>
          </defs>
          ${gridLinesHtml}
          ${xLabelsHtml}
          ${tPaths.areaD ? `<path d="${tPaths.areaD}" fill="url(#agy-grad-3p)" />` : ''}
          ${gPaths.areaD ? `<path d="${gPaths.areaD}" fill="url(#agy-grad-gemini)" />` : ''}
          ${gPaths.lineD ? `<path d="${gPaths.lineD}" fill="none" stroke="var(--chart-2, #2eb88a)" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" />` : ''}
          ${tPaths.lineD ? `<path d="${tPaths.lineD}" fill="none" stroke="var(--chart-1, #2662d9)" stroke-width="2.1" stroke-dasharray="5 3" stroke-linecap="round" stroke-linejoin="round" />` : ''}
          ${gPaths.lastPt ? `<circle cx="${gPaths.lastPt.x.toFixed(1)}" cy="${gPaths.lastPt.y.toFixed(1)}" r="3.2" fill="var(--chart-2, #2eb88a)" stroke="var(--card)" stroke-width="1.3" />` : ''}
          ${tPaths.lastPt ? `<circle cx="${tPaths.lastPt.x.toFixed(1)}" cy="${tPaths.lastPt.y.toFixed(1)}" r="4.8" fill="none" stroke="var(--chart-1, #2662d9)" stroke-width="1.9" />` : ''}
        </svg>
        <div class="agy-chart-legend">
          <div class="agy-chart-legend-items">
            <span class="agy-legend-item">
              <span class="agy-legend-swatch" style="background: var(--chart-2, #2eb88a);"></span>
              <span>Gemini (${state.chartWindow === 'weekly' ? '每周' : '5h'}): ${escapeHtml(gLatestText)}</span>
            </span>
            <span class="agy-legend-item">
              <span class="agy-legend-swatch agy-swatch-dashed" style="border-color: var(--chart-1, #2662d9);"></span>
              <span>Claude &amp; GPT (${state.chartWindow === 'weekly' ? '每周' : '5h'}): ${escapeHtml(tLatestText)}</span>
            </span>
          </div>
          <span>当前跨度采样点数：${sampleCount}</span>
        </div>
        ${coldStartNote}
      </div>
      ${renderPoolCards(data, history?.buckets, {
        showBurnRate: true,
        isLoading: state.isLoading,
        wakingPoolKeys: state.wakingPoolKeys,
      })}
    </section>
  `;
}

function renderModelsSection(state, data) {
  const liveModels = Array.isArray(data?.availableModels) ? data.availableModels : [];
  const planBadge = inferPlanBadge(liveModels);
  const activeModel = data?.activeModel || 'Orchestrator (Neon)';

  if (!liveModels.length) {
    return `
      <div class="agy-models-section">
        <div class="agy-models-head">
          <div class="agy-models-title-group">
            <h4 class="agy-models-title">支持模型列表</h4>
            <span class="agy-badge ${planBadge.badgeClass}" title="${escapeHtml(planBadge.title)}">${escapeHtml(planBadge.label)}</span>
          </div>
        </div>
        <div class="agy-models-note">${
          state.isLoading ? '正在同步当前账号支持的模型列表...' : '暂未获取到模型列表，请点击右上角刷新重试'
        }</div>
      </div>
    `;
  }

  const items = buildModelItems(liveModels, activeModel, data?.groups);
  const availCount = items.filter((m) => m.available).length;
  const unavailCount = items.length - availCount;
  const activeLower = String(activeModel || '').trim().toLowerCase();

  const filtered = items.filter((item) => {
    if (state.modelFilter === 'available') return item.available;
    if (state.modelFilter === 'unavailable') return !item.available;
    return true;
  });

  const cardsHtml = filtered.length
    ? `<div class="agy-models-grid">${filtered
        .map((item) => {
          const isExpanded = state.expandedModelIds.has(item.id);
          const dotClass = !item.available
            ? 'agy-dot-off'
            : item.quotaExhausted
              ? 'agy-dot-danger'
              : item.deprecatedDate
                ? 'agy-dot-warn'
                : 'agy-dot-ok';

          const statusPills = [];
          if (item.isDefault) statusPills.push('<span class="agy-badge agy-badge-pro agy-pill-sm">当前默认</span>');
          if (item.isNew) statusPills.push('<span class="agy-badge agy-badge-pro agy-pill-sm">新增</span>');
          if (item.quotaExhausted) statusPills.push('<span class="agy-badge agy-badge-danger agy-pill-sm">配额耗尽</span>');
          if (item.deprecatedDate && item.available) statusPills.push('<span class="agy-badge agy-badge-warn agy-pill-sm">11/30 下线</span>');
          if (!item.available) {
            statusPills.push(
              `<span class="agy-badge agy-badge-muted agy-pill-sm">${item.enterpriseOnly ? '企业版专属' : '套餐不支持'}</span>`
            );
          }

          const iconChar = item.badgeType === 'info' ? 'i' : '!';
          const severityClass =
            item.badgeType === 'danger' ? 'is-danger' : item.badgeType === 'warn' ? 'is-warn' : '';
          const detailClass =
            item.detailSeverity === 'danger' ? 'is-danger' : item.detailSeverity === 'warn' ? 'is-warn' : '';
          const tooltipText = item.detailSub ? `${item.detailMain}（${item.detailSub}）` : item.detailMain;

          const variantsRowHtml =
            item.available && item.variants.length > 0
              ? `<div class="agy-variant-row">${item.variants
                  .map((v) => {
                    const isVarActive = v.label.toLowerCase() === activeLower || v.id.toLowerCase() === activeLower;
                    return `<button type="button" class="agy-variant-btn ${isVarActive ? 'is-active' : ''}"
                      data-action="set-model" data-value="${escapeHtml(v.label)}" aria-pressed="${isVarActive ? 'true' : 'false'}"
                      title="点击设为默认：${escapeHtml(v.label)}" ${state.isSavingSettings ? 'disabled' : ''}>${escapeHtml(v.shortLabel)}${isVarActive ? ' ✓' : ''}</button>`;
                  })
                  .join('')}</div>`
              : '';

          const cardAttrs = item.available ? '' : `data-action="toggle-model-detail" data-value="${escapeHtml(item.id)}"`;
          return `
            <div class="agy-model-card ${item.available ? (item.isDefault ? 'is-default' : '') : 'is-disabled'}" ${cardAttrs}>
              <div class="agy-model-top">
                <div class="agy-model-name-wrap">
                  <span class="agy-dot ${dotClass}" aria-hidden="true"></span>
                  <span class="agy-model-name">${escapeHtml(item.name)}</span>
                  ${statusPills.join('')}
                </div>
                <button type="button" class="agy-info-btn ${severityClass}" data-action="toggle-model-detail"
                  data-value="${escapeHtml(item.id)}" aria-expanded="${isExpanded ? 'true' : 'false'}"
                  aria-label="查看 ${escapeHtml(item.name)} 详情" title="${escapeHtml(tooltipText)}">${iconChar}</button>
              </div>
              <div class="agy-model-meta">
                <span>${escapeHtml(item.available ? '点击档位一键设为默认' : item.variantsText)}</span>
                <span>${escapeHtml(item.poolLabel)}</span>
              </div>
              ${variantsRowHtml}
              ${
                isExpanded
                  ? `<div class="agy-model-detail ${detailClass}">
                       <div>${escapeHtml(item.detailMain)}</div>
                       ${item.detailSub ? `<div class="agy-model-detail-sub">${escapeHtml(item.detailSub)}</div>` : ''}
                     </div>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}</div>`
    : '<div class="agy-models-note">当前筛选条件下暂无模型</div>';

  return `
    <div class="agy-models-section">
      <div class="agy-models-head">
        <div class="agy-models-title-group">
          <h4 class="agy-models-title">支持模型列表</h4>
          <span class="agy-badge agy-badge-muted">${availCount} / ${items.length} 可用</span>
        </div>
        <div class="agy-models-controls">
          ${
            state.modelsExpanded
              ? `<div class="agy-seg" role="tablist" aria-label="模型筛选">
                   <button type="button" role="tab" aria-selected="${state.modelFilter === 'all' ? 'true' : 'false'}" class="agy-seg-btn ${state.modelFilter === 'all' ? 'is-active' : ''}" data-action="set-model-filter" data-value="all">全部 (${items.length})</button>
                   <button type="button" role="tab" aria-selected="${state.modelFilter === 'available' ? 'true' : 'false'}" class="agy-seg-btn ${state.modelFilter === 'available' ? 'is-active' : ''}" data-action="set-model-filter" data-value="available">可用 (${availCount})</button>
                   <button type="button" role="tab" aria-selected="${state.modelFilter === 'unavailable' ? 'true' : 'false'}" class="agy-seg-btn ${state.modelFilter === 'unavailable' ? 'is-active' : ''}" data-action="set-model-filter" data-value="unavailable">不可用 (${unavailCount})</button>
                 </div>`
              : ''
          }
          <button type="button" class="agy-btn agy-btn-sm" id="agy-models-expand-btn" data-action="toggle-models-expand">
            ${state.modelsExpanded ? '收起' : '展开'}
          </button>
        </div>
      </div>
      ${state.modelsExpanded ? cardsHtml : ''}
    </div>
  `;
}

export function renderCreditsAndModelsSection(state, data) {
  if (data?.status === 'unauthenticated' || data?.status === 'ineligible') return '';
  const isPrimary = data ? Boolean(data.isPrimary) : true;
  const activeModel = data?.activeModel || 'Orchestrator (Neon)';
  const useG1Credits = Boolean(data?.useG1Credits);
  const creditsObj = data?.credits;
  const remainingCreditsText =
    typeof creditsObj?.remainingCredits === 'number' ? String(creditsObj.remainingCredits) : '--';
  const upgradeUri =
    typeof creditsObj?.upgradeUri === 'string' && creditsObj.upgradeUri.startsWith('https://')
      ? creditsObj.upgradeUri
      : 'https://antigravity.google/g1-upgrade';

  const liveModels = Array.isArray(data?.availableModels) ? data.availableModels : [];
  const selectOptions = buildGroupedModelOptions(liveModels, activeModel);

  const settingsHint = state.isSavingSettings
    ? '正在写入 settings.json...'
    : isPrimary
      ? '写入 ~/.gemini/antigravity-cli/settings.json，新开的 agy / Orca 对话立即生效（已打开的长驻进程需新建会话）。'
      : `写入独立 Profile（${data?.label || data?.id}）的隔离 settings.json，不影响主账号默认模型设置。`;

  const wakeupCfg = state.wakeupConfig || { enabled: true, pools: ['gemini'] };
  const autoWeeklyEnabled = Boolean(wakeupCfg.enabled);
  const includesBothPools = Array.isArray(wakeupCfg.pools) && wakeupCfg.pools.includes('3p');

  return `
    <section class="agy-card" aria-label="AI Credits 与默认模型切换">
      <div class="agy-head">
        <div class="agy-title-wrap">
          <h3 class="agy-section-title">AI Credits、默认模型切换与支持列表</h3>
          <div class="agy-subtitle">快速切换当前 Profile 默认模型与 Google One AI Credits 超额兜底开关</div>
        </div>
      </div>
      <div class="agy-grid">
        <div class="agy-subcard">
          <div class="agy-subcard-head">
            <h4 class="agy-subcard-title">默认模型快捷切换</h4>
            <span class="agy-badge agy-badge-pro">${escapeHtml(activeModel)}</span>
          </div>
          <select class="agy-select" id="agy-model-select" data-action="select-model" aria-label="选择 agy 默认模型" ${
            !liveModels.length || state.isSavingSettings ? 'disabled' : ''
          }>
            ${liveModels.length ? selectOptions : '<option value="">正在加载可用模型...</option>'}
          </select>
          <div class="agy-subtitle">${escapeHtml(settingsHint)}</div>
        </div>
        <div class="agy-subcard">
          <div class="agy-subcard-head">
            <h4 class="agy-subcard-title">AI Credits 余额</h4>
            <a class="agy-btn agy-btn-sm" href="${escapeHtml(upgradeUri)}" target="_blank" rel="noopener noreferrer">查看 / 增购 ↗</a>
          </div>
          <div class="agy-credits-row">
            <span class="agy-credits-val">${escapeHtml(remainingCreditsText)} <span class="agy-credits-unit">Credits</span></span>
            <span class="agy-badge agy-badge-muted">${
              creditsObj?.fetchedAt ? escapeHtml(formatRelativeTime(creditsObj.fetchedAt)) : '等待同步'
            }</span>
          </div>
          <div class="agy-switch-row">
            <div>
              <div class="agy-switch-title">AI Credits 超额兜底 (useG1Credits)</div>
              <div class="agy-switch-desc">主套餐额度耗尽时自动使用 Credits 继续对话</div>
            </div>
            <button type="button" role="switch" class="agy-switch" id="agy-g1-toggle" data-action="toggle-g1"
              aria-checked="${useG1Credits ? 'true' : 'false'}" aria-label="AI Credits 超额兜底开关" ${
                state.isSavingSettings ? 'disabled' : ''
              }><span class="agy-switch-thumb"></span></button>
          </div>
        </div>
      </div>
      <div class="agy-wakeup-config-row">
        <div class="agy-wakeup-config-main">
          <div class="agy-switch-title">周额度刷新后自动激活计时（低频安全模式）</div>
          <div class="agy-switch-desc">仅当周额度与 5h 额度均为 100% 且未开始计时时，随机延迟 2–15 分钟发 1 次轻量请求并立即清理会话（同账号每周最多自动 1 次，不返回内容）。</div>
        </div>
        <div class="agy-wakeup-config-controls">
          <div class="agy-seg" role="tablist" aria-label="自动激活模型池">
            <button type="button" role="tab" aria-selected="${!includesBothPools ? 'true' : 'false'}" class="agy-seg-btn ${!includesBothPools ? 'is-active' : ''}" data-action="set-auto-weekly-pools" data-value="gemini" ${state.isSavingWakeupConfig || !autoWeeklyEnabled ? 'disabled' : ''}>仅 Gemini</button>
            <button type="button" role="tab" aria-selected="${includesBothPools ? 'true' : 'false'}" class="agy-seg-btn ${includesBothPools ? 'is-active' : ''}" data-action="set-auto-weekly-pools" data-value="all" ${state.isSavingWakeupConfig || !autoWeeklyEnabled ? 'disabled' : ''}>全部池</button>
          </div>
          <button type="button" role="switch" class="agy-switch" id="agy-auto-weekly-toggle" data-action="toggle-auto-weekly-wakeup"
            aria-checked="${autoWeeklyEnabled ? 'true' : 'false'}" aria-label="周额度刷新自动激活开关" ${
              state.isSavingWakeupConfig ? 'disabled' : ''
            }><span class="agy-switch-thumb"></span></button>
        </div>
      </div>
      ${renderModelsSection(state, data)}
    </section>
  `;
}

export function renderAgentsAndStorageSection(state, data) {
  const agents = state.detailsData?.agents;
  const summary = agents?.summary || data?.agentSummary || null;
  const isPrimary = data ? Boolean(data.isPrimary) : true;
  if (
    (data?.status === 'unauthenticated' || data?.status === 'ineligible') &&
    (!summary || summary.conversationCount === 0)
  ) {
    return '';
  }

  const processes = Array.isArray(agents?.processes) ? agents.processes : [];
  const storage = agents?.storage || null;
  const conversations = Array.isArray(agents?.conversations) ? agents.conversations : [];
  const badge = getAgentStatusBadge(summary);
  const runningConvs = conversations.filter((c) => c.runStatus === 'running');

  const procsHtml = processes.length
    ? `<div class="agy-proc-list">${processes
        .map(
          (p) => `<div class="agy-proc-item">
            <span><strong>${escapeHtml(String(p.mode || 'cli').toUpperCase())}</strong> · PID ${escapeHtml(String(p.pid))}</span>
            <span>CPU ${escapeHtml(Number(p.cpuPct || 0).toFixed(1))}% · MEM ${escapeHtml(Number(p.memPct || 0).toFixed(1))}% · 运行 ${escapeHtml(p.elapsed || '-')}</span>
          </div>`
        )
        .join('')}</div>`
    : `<div class="agy-subtitle">${
        isPrimary
          ? '当前无运行中的 agy / ACP 后台进程'
          : '宿主机活跃 agy / ACP 进程监控归属主账号，此隔离 Profile 仅统计自身会话存储。'
      }</div>`;

  const runningNoticeHtml = runningConvs.length
    ? `<div class="agy-note-box"><strong>活跃对话 (${runningConvs.length})：</strong>${runningConvs
        .slice(0, 3)
        .map((c) => `${escapeHtml(c.title)}（${c.stepCount} 步）`)
        .join('、')}</div>`
    : '';

  const breakdownHtml = storage
    ? `<div class="agy-chip-row">
         <span class="agy-badge agy-badge-muted">conversations: ${escapeHtml(formatBytes(storage.conversationsBytes))}</span>
         <span class="agy-badge agy-badge-muted">brain: ${escapeHtml(formatBytes(storage.brainBytes))}</span>
         <span class="agy-badge agy-badge-muted">log: ${escapeHtml(formatBytes(storage.logBytes))}</span>
         <span class="agy-badge agy-badge-muted">DB: ${escapeHtml(formatBytes(storage.dbBytes))}</span>
       </div>`
    : '';

  const cr = state.compactResult;
  const compactResultHtml = cr
    ? `<div class="agy-compact-output">
         <strong>${cr.error ? '执行异常：' : cr.dryRun ? '预检结果：' : '压缩完成：'}</strong>${escapeHtml(
           cr.error ||
             `${!cr.dryRun && cr.savedBytes > 0 ? `已释放 ${formatBytes(cr.savedBytes)} · ` : ''}${cr.output}`
         )}
       </div>`
    : '';

  const convRowsHtml = state.conversationsExpanded
    ? conversations.length
      ? `<div class="agy-conv-list">${conversations
          .map((c) => {
            const isRun = c.runStatus === 'running';
            return `<div class="agy-conv-row">
              <div class="agy-conv-main">
                <div class="agy-conv-title">
                  <span class="agy-dot ${isRun ? 'agy-dot-ok agy-dot-pulse' : 'agy-dot-off'}" aria-hidden="true"></span>
                  <span>${escapeHtml(c.title || '(未命名会话)')}</span>
                  ${isRun ? '<span class="agy-badge agy-badge-pro agy-pill-sm">运行中</span>' : ''}
                </div>
                <div class="agy-conv-meta">${escapeHtml(`${c.stepCount ? `${c.stepCount} 步 · ` : ''}${c.modified || '-'}${c.workspace ? ` · ${c.workspace}` : ''}`)}</div>
              </div>
              <div class="agy-conv-size">${escapeHtml(c.sizeText || '-')}</div>
            </div>`;
          })
          .join('')}</div>`
      : '<div class="agy-models-note">暂无已保存的会话记录</div>'
    : '';

  const sectionSubtitle = isPrimary
    ? '读取本地进程、conversation_summaries.db 与 agy conversations 占用，支持安全压缩空闲会话'
    : '隔离 Profile 存储统计与会话压缩（宿主机活跃进程监控仅归属主账号）';

  return `
    <section class="agy-card" aria-label="Agent 状态与会话存储治理">
      <div class="agy-head">
        <div class="agy-title-wrap">
          <div class="agy-title-row">
            <h3 class="agy-section-title">Agent 实时状态与会话存储治理</h3>
            <span class="agy-badge ${badge.badgeClass}">
              <span class="agy-dot ${badge.dotClass} ${badge.pulse ? 'agy-dot-pulse' : ''}" aria-hidden="true"></span>
              <span>${escapeHtml(badge.text)}</span>
            </span>
          </div>
          <div class="agy-subtitle">${escapeHtml(sectionSubtitle)}</div>
          ${agents?.error ? `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(agents.error)}</div>` : ''}
        </div>
      </div>
      <div class="agy-grid">
        <div class="agy-subcard">
          <div class="agy-subcard-head">
            <h4 class="agy-subcard-title">实时 Agent 进程</h4>
            <span class="agy-badge agy-badge-muted">${processes.length} 个进程</span>
          </div>
          ${procsHtml}
          ${runningNoticeHtml}
        </div>
        <div class="agy-subcard">
          <div class="agy-subcard-head">
            <h4 class="agy-subcard-title">会话磁盘占用与压缩</h4>
            <span class="agy-badge">${
              summary
                ? escapeHtml(`${summary.conversationCount} 个 · ${summary.totalSizeText || formatBytes(summary.totalSizeBytes)}`)
                : state.isDetailsLoading
                  ? '统计中...'
                  : '--'
            }</span>
          </div>
          ${breakdownHtml}
          <div class="agy-actions agy-compact-actions">
            <button type="button" class="agy-btn" id="agy-compact-dry-btn" data-action="compact" data-dry-run="true" ${
              state.isCompacting ? 'disabled' : ''
            }>${state.isCompacting ? '执行中...' : '预检 (Dry Run)'}</button>
            <button type="button" class="agy-btn agy-btn-primary" id="agy-compact-run-btn" data-action="compact" data-dry-run="false" ${
              state.isCompacting ? 'disabled' : ''
            }>${state.isCompacting ? '压缩中...' : '一键压缩空闲会话'}</button>
          </div>
          ${compactResultHtml}
        </div>
      </div>
      <div class="agy-conv-wrap">
        <div class="agy-conv-head">
          <span class="agy-conv-head-title">已保存会话明细 (${conversations.length})</span>
          <button type="button" class="agy-btn agy-btn-sm" id="agy-conv-toggle-btn" data-action="toggle-convs">
            ${state.conversationsExpanded ? '收起列表' : `展开列表 (${conversations.length})`}
          </button>
        </div>
        ${convRowsHtml}
      </div>
    </section>
  `;
}

export function renderProfileManagementSection(
  state,
  { isProfileAuthenticated, isProfileSameAsPrimary, resolveProfileStatusVisual }
) {
  const profiles = Array.isArray(state.profiles) ? state.profiles : [];
  const selectedId = state.selectedProfileId || 'primary';
  const maxProfiles = Number(state.maxProfiles) > 0 ? Number(state.maxProfiles) : 20;
  const isMgmtBusy = Boolean(state.isMutatingProfile || state.promotingProfileId);

  const rowsHtml = profiles
    .map((p) => {
      const authed = isProfileAuthenticated(p);
      const isSelected = p.id === selectedId;
      const isShared = Boolean(!p.isPrimary && p.sharedWithProfileId);
      const sharedLabel = p.sharedWithProfileLabel || p.sharedWithProfileId || '主账号';
      const isRenaming = state.renamingProfileId === p.id;
      const isDeleting = state.confirmDeleteProfileId === p.id;
      const isPromotingThis = state.promotingProfileId === p.id;
      const isSamePrimary = isProfileSameAsPrimary(p, profiles);
      const vis = resolveProfileStatusVisual(p);
      const subText = isShared
        ? `${p.accountEmail ? `${p.accountEmail} · ` : ''}与「${sharedLabel}」同账号，已跳过重复查询并在切换条折叠`
        : vis.mgrSubText;

      let rightHtml = '';
      if (isRenaming) {
        rightHtml = `<div class="agy-inline-form">
          <input type="text" class="agy-input agy-input-sm agy-rename-input" id="agy-rename-input-${escapeHtml(p.id)}"
            data-profile-id="${escapeHtml(p.id)}" value="${escapeHtml(p.label || p.id)}" maxlength="24"
            placeholder="输入新名称" ${isMgmtBusy ? 'disabled' : ''} />
          <button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-action="profile-rename-submit" data-value="${escapeHtml(p.id)}" ${isMgmtBusy ? 'disabled' : ''}>保存</button>
          <button type="button" class="agy-btn agy-btn-sm" data-action="profile-rename-cancel" ${isMgmtBusy ? 'disabled' : ''}>取消</button>
        </div>`;
      } else if (isDeleting) {
        rightHtml = `<div class="agy-inline-confirm">
          <span class="agy-confirm-text">确认删除此隔离目录？</span>
          <button type="button" class="agy-btn agy-btn-danger agy-btn-sm" data-action="profile-delete-confirm" data-value="${escapeHtml(p.id)}" ${isMgmtBusy ? 'disabled' : ''}>确认删除</button>
          <button type="button" class="agy-btn agy-btn-sm" data-action="profile-delete-cancel" ${isMgmtBusy ? 'disabled' : ''}>取消</button>
        </div>`;
      } else {
        const authBtnLabel = authed ? '换号' : p.errorKind === 'expired' ? '重登' : '登录';
        const promoteActionHtml =
          !p.isPrimary && authed && p.status !== 'ineligible'
            ? isSamePrimary
              ? `<button type="button" class="agy-btn agy-btn-sm" disabled title="宿主机主账号当前已在使用此 Google 账号">当前主号</button>`
              : `<button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-action="profile-promote" data-value="${escapeHtml(p.id)}" title="复用此账号凭证切换宿主机主账号，无需重新登录" ${isMgmtBusy ? 'disabled' : ''}>${isPromotingThis ? '切换中...' : '设为主号'}</button>`
            : '';

        rightHtml = `<div class="agy-profile-mgr-actions">
          ${promoteActionHtml}
          <button type="button" class="agy-btn agy-btn-sm" data-action="open-switch-for-profile" data-value="${escapeHtml(p.id)}" ${isMgmtBusy ? 'disabled' : ''}>${authBtnLabel}</button>
          <button type="button" class="agy-btn agy-btn-sm" data-action="profile-rename-open" data-value="${escapeHtml(p.id)}" ${isMgmtBusy ? 'disabled' : ''}>重命名</button>
          ${!p.isPrimary ? `<button type="button" class="agy-btn agy-btn-danger-outline agy-btn-sm" data-action="profile-delete-ask" data-value="${escapeHtml(p.id)}" ${isMgmtBusy ? 'disabled' : ''}>删除</button>` : ''}
        </div>`;
      }

      const rowClasses = ['agy-profile-mgr-row'];
      if (isSelected) rowClasses.push('is-selected');
      if (isShared) rowClasses.push('is-shared');

      return `<div class="${rowClasses.join(' ')}">
        <div class="agy-profile-mgr-info">
          <div class="agy-profile-mgr-title">
            <span class="agy-dot ${vis.dotClass}" aria-hidden="true"></span>
            <span>${escapeHtml(p.label || p.id)}</span>
            <span class="agy-badge ${p.isPrimary ? 'agy-badge-pro' : 'agy-badge-muted'} agy-pill-sm">${p.isPrimary ? '主账号' : '隔离目录'}</span>
            ${isShared ? `<span class="agy-badge agy-badge-info agy-pill-sm" title="与「${escapeHtml(sharedLabel)}」为同一 Google 账号，自动共享额度并跳过重复采集，顶部切换条已折叠">与${escapeHtml(sharedLabel)}同步</span>` : ''}
            ${isSelected ? '<span class="agy-badge agy-badge-info agy-pill-sm">当前查看</span>' : ''}
          </div>
          <div class="agy-profile-mgr-sub">${escapeHtml(subText)}</div>
        </div>
        ${rightHtml}
      </div>`;
    })
    .join('');

  const addFooterHtml = state.addingProfile
    ? `<div class="agy-inline-form agy-add-profile-form">
         <input type="text" class="agy-input" id="agy-add-profile-input" maxlength="24" placeholder="输入新 Profile 名称（如：工作号）" ${isMgmtBusy ? 'disabled' : ''} />
         <div class="agy-inline-form-btns">
           <button type="button" class="agy-btn agy-btn-primary" id="agy-add-profile-submit" data-action="profile-add-submit" ${isMgmtBusy ? 'disabled' : ''}>${state.isMutatingProfile ? '创建中...' : '创建'}</button>
           <button type="button" class="agy-btn" data-action="profile-add-cancel" ${isMgmtBusy ? 'disabled' : ''}>取消</button>
         </div>
       </div>`
    : profiles.length < maxProfiles
      ? `<div class="agy-profile-mgr-foot"><button type="button" class="agy-btn" id="agy-add-profile-btn" data-action="profile-add-open" ${isMgmtBusy ? 'disabled' : ''}>+ 新增账号 Profile</button></div>`
      : `<div class="agy-profile-mgr-foot agy-subtitle">已达当前上限（${maxProfiles} 个 Profile），如需新增可先删除闲置账号或调高 MAX_PROFILES。</div>`;

  return `
    <section class="agy-card" aria-label="多账号 Profile 管理">
      <div class="agy-head">
        <div class="agy-title-wrap">
          <div class="agy-title-row">
            <h3 class="agy-section-title">多账号 Profile 管理</h3>
            <span class="agy-badge agy-badge-muted">${profiles.length} / ${maxProfiles}</span>
          </div>
          <div class="agy-subtitle">每个 Profile 拥有完全隔离的 HOME 目录与 OAuth 凭证，互不覆盖；支持将任意已登录副号一键设为主号（免重登），同邮箱自动共享采集结果并折叠重复切换项。</div>
        </div>
      </div>
      <div class="agy-profile-mgr-list">${rowsHtml}</div>
      ${addFooterHtml}
    </section>
  `;
}
