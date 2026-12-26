import {
  bucketLabel,
  bucketOrder,
  escapeHtml,
  extractLivePctMap,
  formatBytes,
  formatDurationMinutes,
  formatModelSummary,
  formatPercent,
  formatPoolTitle,
  formatRelativeTime,
  formatResetTime,
  getBarColor,
  getBucketAnalyticsKey,
  isThirdPartyGroup,
} from '../api.js';
import { buildModelItems, getAgentStatusBadge, inferPlanBadge } from '../models.js';
import { ICONS, renderErrorText, renderWakeupStatusHtml } from '../ui/shared.js';
import {
  renderAgentsAndStorageSection,
  renderChartSection,
  renderCreditsAndModelsSection,
  renderProfileManagementSection,
} from './sections.js';

function isProfileAuthenticated(data) {
  return Boolean(data && data.status !== 'unauthenticated' && data.authenticated !== false);
}

function getEffectiveGeminiFraction(profile) {
  const groups = Array.isArray(profile?.groups) ? profile.groups : [];
  const geminiGroup = groups.find((g) => !isThirdPartyGroup(g));
  const buckets = Array.isArray(geminiGroup?.buckets) ? geminiGroup.buckets : [];
  const fracs = buckets
    .map((b) => Number(b?.remaining_fraction))
    .filter((n) => Number.isFinite(n));
  if (!fracs.length) return null;
  return Math.max(0, Math.min(1, Math.min(...fracs)));
}

function getEmailLocalPart(email) {
  if (typeof email !== 'string' || !email.includes('@')) return email || '';
  return email.split('@')[0];
}

function isLocationIneligible(data) {
  return (
    data?.errorKind === 'ineligible_location' ||
    (data?.errorKind !== 'ineligible' &&
      /location|country|region/i.test(String(data?.lastError || '')))
  );
}

function resolveProfilePlanBadge(data) {
  if (data?.status === 'unauthenticated') {
    if (data?.errorKind === 'expired') {
      return {
        label: '登录已过期',
        title: data?.lastError || '登录凭证已过期或被撤销，请重新授权',
        badgeClass: 'agy-badge-warn',
      };
    }
    return { label: '未登录', title: '此 Profile 尚未授权 Google 账号', badgeClass: 'agy-badge-muted' };
  }
  if (data?.status === 'ineligible') {
    return {
      label: isLocationIneligible(data) ? '地区受限' : '账号受限',
      title: data?.lastError || '当前账号暂不符合 Antigravity 使用资格',
      badgeClass: 'agy-badge-warn',
    };
  }
  if (data?.status === 'error') {
    return { label: '采集异常', title: data?.lastError || '获取额度失败', badgeClass: 'agy-badge-danger' };
  }
  return inferPlanBadge(data?.availableModels);
}

function resolveProfileStatusVisual(profile) {
  const authed = isProfileAuthenticated(profile);
  const emailLocal = profile?.accountEmail ? getEmailLocalPart(profile.accountEmail) : '';
  const minFrac = authed ? getEffectiveGeminiFraction(profile) : null;

  if (!authed) {
    if (profile?.errorKind === 'expired') {
      return {
        dotClass: 'agy-dot-warn',
        pctText: '已过期',
        pctColor: '',
        pctMuted: true,
        subText: emailLocal ? `${emailLocal} · 已过期` : '登录已过期',
        mgrSubText: `${profile?.accountEmail ? `${profile.accountEmail} · ` : ''}登录凭证已过期或被撤销，请重新授权`,
        title: profile?.lastError || '登录凭证已过期，请重新授权',
      };
    }
    return {
      dotClass: 'agy-dot-off',
      pctText: '未登录',
      pctColor: '',
      pctMuted: true,
      subText: '点击授权登录',
      mgrSubText: '尚未登录 Google 账号',
      title: '',
    };
  }

  if (profile?.status === 'ineligible') {
    const label = isLocationIneligible(profile) ? '地区受限' : '受限';
    return {
      dotClass: 'agy-dot-warn',
      pctText: label,
      pctColor: '',
      pctMuted: true,
      subText: emailLocal || label,
      mgrSubText: `${profile?.accountEmail ? `${profile.accountEmail} · ` : ''}${label}`,
      title: profile?.lastError || '',
    };
  }

  if (profile?.status === 'stale' && profile?.lastError && minFrac !== null) {
    const { pct, text } = formatPercent(minFrac);
    return {
      dotClass: 'agy-dot-warn',
      pctText: text,
      pctColor: getBarColor(pct),
      pctMuted: false,
      subText: emailLocal ? `同步异常 · ${emailLocal}` : '同步异常',
      mgrSubText: `${profile?.accountEmail ? `${profile.accountEmail} · ` : ''}同步异常（${profile.lastError}）`,
      title: profile.lastError,
    };
  }

  if (minFrac !== null) {
    const { pct, text } = formatPercent(minFrac);
    return {
      dotClass: pct < 20 ? 'agy-dot-danger' : pct < 50 ? 'agy-dot-warn' : 'agy-dot-ok',
      pctText: text,
      pctColor: getBarColor(pct),
      pctMuted: false,
      subText: emailLocal || '已登录',
      mgrSubText: profile?.accountEmail || '已登录',
      title: '',
    };
  }

  if (profile?.status === 'error') {
    return {
      dotClass: 'agy-dot-danger',
      pctText: '异常',
      pctColor: '',
      pctMuted: true,
      subText: emailLocal ? `${emailLocal} · 异常` : '采集异常',
      mgrSubText: `${profile?.accountEmail ? `${profile.accountEmail} · ` : ''}采集异常（${profile?.lastError || '未知错误'}）`,
      title: profile?.lastError || '',
    };
  }

  return {
    dotClass: 'agy-dot-info',
    pctText: '--',
    pctColor: '',
    pctMuted: true,
    subText: emailLocal || '已登录 · 同步中',
    mgrSubText: profile?.accountEmail || '已登录（同步中）',
    title: '',
  };
}

function isProfileSameAsPrimary(profile, profiles) {
  if (!profile || profile.isPrimary) return false;
  const primary = Array.isArray(profiles) ? profiles.find((p) => p && p.isPrimary) : null;
  if (!primary || !isProfileAuthenticated(primary) || !isProfileAuthenticated(profile)) return false;
  return profile.sharedWithProfileId === primary.id;
}

export function getVisibleSwitcherProfiles(profiles) {
  const list = Array.isArray(profiles) ? profiles : [];
  return list.filter((p) => p && (!p.sharedWithProfileId || p.isPrimary));
}

export function renderProfileSwitcherHtml(state) {
  const profiles = getVisibleSwitcherProfiles(state.profiles);
  if (profiles.length === 0) return '';

  const selectedId = profiles.some((p) => p.id === state.selectedProfileId)
    ? state.selectedProfileId
    : profiles[0]?.id || 'primary';
  const tabsHtml = profiles
    .map((p) => {
      const isSelected = p.id === selectedId;
      const vis = resolveProfileStatusVisual(p);
      const pctHtml = vis.pctMuted
        ? `<span class="agy-profile-tab-pct is-muted">${escapeHtml(vis.pctText)}</span>`
        : `<span class="agy-profile-tab-pct" style="color: ${vis.pctColor};">${escapeHtml(vis.pctText)}</span>`;
      const titleAttr = vis.title ? ` title="${escapeHtml(vis.title)}"` : '';
      return `<button type="button" role="tab" aria-selected="${isSelected ? 'true' : 'false'}"
        class="agy-profile-tab ${isSelected ? 'is-active' : ''}" data-action="select-profile"
        data-value="${escapeHtml(p.id)}"${titleAttr}>
        <span class="agy-profile-tab-top">
          <span class="agy-profile-tab-left"><span class="agy-dot ${vis.dotClass}" aria-hidden="true"></span>
            <span class="agy-profile-tab-label">${escapeHtml(p.label || p.id)}</span></span>
          ${pctHtml}
        </span>
        <span class="agy-profile-tab-sub">${escapeHtml(vis.subText)}</span>
      </button>`;
    })
    .join('');

  return `<div class="agy-profile-bar ${profiles.length > 3 ? 'is-scrollable' : ''}" role="tablist" aria-label="切换账号 Profile">${tabsHtml}</div>`;
}

function renderSubtitle(state, data, pollSuffix, { includeEmail = true, activeModel = '' } = {}) {
  if (state.noticeText) {
    return `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(state.noticeText)}</div>`;
  }
  if ((state.isLoading || state.isDetailsLoading) && !data) {
    return `<div class="agy-subtitle">正在获取 Antigravity 数据...</div>`;
  }
  if (data?.status === 'unauthenticated') {
    if (data?.errorKind === 'expired') {
      const emailPrefix = data?.accountEmail ? `${data.accountEmail} · ` : '';
      return `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(`${emailPrefix}登录凭证已过期或被撤销，请重新授权`)}</div>`;
    }
    const scopeHint = data?.isPrimary ? '主账号环境' : '独立隔离 HOME · 不影响主账号';
    return `<div class="agy-subtitle">${escapeHtml(`尚未登录 Google 账号 · ${scopeHint}`)}</div>`;
  }
  if (data?.status === 'ineligible') {
    const emailPrefix = data?.accountEmail ? `${data.accountEmail} · ` : '';
    const reasonHint = isLocationIneligible(data)
      ? '账号地区暂不支持 Antigravity'
      : '当前账号暂不符合 Antigravity 使用资格';
    return `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(`${emailPrefix}${reasonHint}`)}</div>`;
  }

  const parts = [];
  if (includeEmail && data?.accountEmail) parts.push(data.accountEmail);
  if (activeModel) parts.push(activeModel);
  parts.push(formatRelativeTime(data?.fetchedAt));

  if (data?.stale && data?.lastError) {
    parts.push(`同步重试中（${data.lastError}）`);
    return `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(parts.join(' · '))}</div>`;
  }
  if (data?.refreshing) parts.push('后台同步中');
  if (pollSuffix) parts.push(pollSuffix);
  return `<div class="agy-subtitle">${escapeHtml(parts.join(' · '))}</div>`;
}

function renderSwitchAndRefreshButtons(isRefreshing, data, state = {}) {
  const isUnauth = data?.status === 'unauthenticated';
  const profiles = Array.isArray(state?.profiles) ? state.profiles : [];
  const isPromotingThis = Boolean(data?.id && state?.promotingProfileId === data.id);
  const isPromotingAny = Boolean(state?.promotingProfileId);
  const isBusy = Boolean(state?.isMutatingProfile || isPromotingAny);
  const canPromote = Boolean(
    data &&
      !data.isPrimary &&
      isProfileAuthenticated(data) &&
      data.status !== 'ineligible' &&
      !isProfileSameAsPrimary(data, profiles)
  );
  const promoteBtnHtml = canPromote
    ? `<button type="button" class="agy-btn" id="agy-promote-btn" data-action="profile-promote" data-value="${escapeHtml(data.id)}"
        title="复用此账号的 OAuth 凭证直接切换为主账号，无需重新登录" ${isBusy ? 'disabled' : ''}>${isPromotingThis ? '切换中...' : '设为主号'}</button>`
    : '';

  return `${promoteBtnHtml}
    <button type="button" class="agy-btn" id="agy-switch-btn" data-action="open-switch" ${isPromotingAny ? 'disabled' : ''}>
      ${ICONS.switchAccount}<span>${isUnauth ? '登录账号' : '切换账号'}</span>
    </button>
    <button type="button" class="agy-btn" id="agy-refresh-btn" data-action="refresh" ${isRefreshing || isPromotingAny ? 'disabled' : ''}>
      ${ICONS.refresh(isRefreshing)}<span>${isRefreshing ? '刷新中' : '刷新'}</span>
    </button>`;
}

function renderPoolCardsHtml(
  data,
  analyticsBuckets,
  { showBurnRate = false, isLoading = false, wakingPoolKeys = null } = {}
) {
  if (data?.status === 'unauthenticated') {
    const label = data?.label || '此账号';
    if (data?.errorKind === 'expired') {
      const emailPrefix = data?.accountEmail ? `账号 ${data.accountEmail}：` : '';
      return `<div class="agy-unauth-box is-warn">
        <div class="agy-unauth-title">「${escapeHtml(label)}」登录已过期</div>
        <div class="agy-unauth-desc">${renderErrorText(`${emailPrefix}${data?.lastError || '登录凭证已过期或被撤销，请重新完成 Google OAuth 授权。'}`)}</div>
        <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" data-action="open-switch">${ICONS.switchAccount}<span>重新登录授权</span></button>
      </div>`;
    }
    const desc = data?.isPrimary
      ? '完成 Google OAuth 授权后，即可同步额度与燃尽曲线预测。'
      : '该 Profile 使用独立隔离目录（HOME），授权登录不会覆盖或影响主账号的会话与凭证。';
    return `<div class="agy-unauth-box">
      <div class="agy-unauth-title">「${escapeHtml(label)}」尚未登录 Google 账号</div>
      <div class="agy-unauth-desc">${escapeHtml(desc)}</div>
      <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" data-action="open-switch">${ICONS.switchAccount}<span>登录此账号</span></button>
    </div>`;
  }

  if (data?.status === 'ineligible') {
    const label = data?.label || '此账号';
    const isLoc = isLocationIneligible(data);
    return `<div class="agy-unauth-box is-warn">
      <div class="agy-unauth-title">「${escapeHtml(label)}」暂不支持 Antigravity</div>
      <div class="agy-unauth-desc">${renderErrorText(data?.lastError || '当前账号暂不符合 Antigravity 使用资格。')}</div>
      <div class="agy-unauth-actions">
        ${isLoc ? '<a class="agy-btn agy-btn-primary" href="https://policies.google.com/country-association-form" target="_blank" rel="noopener noreferrer">申请更改 Google 账号地区 ↗</a>' : ''}
        <button type="button" class="agy-btn ${isLoc ? '' : 'agy-btn-primary'}" data-action="refresh">重新检测</button>
        <button type="button" class="agy-btn" data-action="open-switch">更换账号</button>
      </div>
    </div>`;
  }

  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const etaSummary = data?.etaSummary || null;

  if (groups.length === 0) {
    if (isLoading) return `<div class="agy-empty">正在从 agy CLI 拉取最新额度，请稍候...</div>`;
    if (data?.lastError) {
      return `<div class="agy-unauth-box is-danger">
        <div class="agy-unauth-title">「${escapeHtml(data?.label || '此账号')}」额度获取失败</div>
        <div class="agy-unauth-desc">${renderErrorText(data.lastError)}</div>
        <div class="agy-unauth-actions">
          <button type="button" class="agy-btn agy-btn-primary" data-action="refresh">重试刷新</button>
          <button type="button" class="agy-btn" data-action="open-switch">切换账号</button>
        </div>
      </div>`;
    }
    return `<div class="agy-empty">暂未获取到额度数据</div>`;
  }

  return `<div class="agy-grid">${groups
    .map((group) => {
      const buckets = [...(group.buckets || [])].sort((a, b) => bucketOrder(a) - bucketOrder(b));
      const summary = formatModelSummary(group);
      const poolKey = group.poolKey || (isThirdPartyGroup(group) ? '3p' : 'gemini');
      const hasPendingBucket = buckets.some((b) => b.timerState === 'pending');
      const profileId = data?.id || 'primary';
      const isWaking = Boolean(wakingPoolKeys?.has(`${profileId}:${poolKey}`));
      const wakeRecord = data?.wakeup?.[poolKey] || null;
      const canWake = Boolean(
        data?.authenticated && data?.status !== 'unauthenticated' && data?.status !== 'ineligible'
      );

      const bucketsHtml = buckets
        .map((bucket) => {
          const { pct, text } = formatPercent(bucket.remaining_fraction);
          const color = getBarColor(pct);
          const resetText = formatResetTime(bucket.reset_time, pct, { timerState: bucket.timerState });
          const bucketKey = getBucketAnalyticsKey(group, bucket);
          const bucketStat = analyticsBuckets?.[bucketKey] || null;
          const eta =
            bucketStat?.etaMinutes !== null && bucketStat?.etaMinutes !== undefined
              ? bucketStat
              : etaSummary && etaSummary.bucketId === bucketKey
                ? etaSummary
                : null;

          let etaHtml = '';
          if (eta && eta.etaMinutes !== null && eta.etaMinutes !== undefined) {
            const dur = formatDurationMinutes(eta.etaMinutes);
            const urgent = Boolean(eta.willExhaustBeforeReset);
            const cls = urgent ? (eta.etaMinutes <= 60 ? 'is-danger' : 'is-warn') : '';
            const rateStr =
              showBurnRate && eta.burnPctPerHour > 0 ? `-${eta.burnPctPerHour.toFixed(1)}%/h · ` : '';
            const label =
              eta.etaMinutes === 0
                ? '已耗尽'
                : urgent
                  ? `预计 ${dur} 用尽（早于重置）`
                  : `按当前速率约 ${dur} 用尽`;
            etaHtml = `<span class="agy-eta-inline ${cls}">${escapeHtml(`${rateStr}${label}`)}</span>`;
          } else if (showBurnRate) {
            etaHtml = `<span class="agy-eta-inline">近期消耗平稳</span>`;
          }

          return `<div class="agy-bucket">
            <div class="agy-bucket-top">
              <span class="agy-bucket-label">${escapeHtml(bucketLabel(bucket))}</span>
              <span class="agy-bucket-pct" style="color: ${color};">${escapeHtml(text)}</span>
            </div>
            <div class="agy-track"><div class="agy-fill" style="width: ${pct.toFixed(1)}%; background: ${color};"></div></div>
            <div class="agy-bucket-reset"><span>${escapeHtml(resetText)}</span>${etaHtml}</div>
          </div>`;
        })
        .join('');

      const pingBtnHtml = canWake
        ? `<button type="button" class="agy-btn agy-btn-sm agy-pool-ping-btn${hasPendingBucket ? ' is-highlight' : ''}"
            data-action="wakeup-pool" data-value="${poolKey}"
            title="${escapeHtml(
              hasPendingBucket
                ? '发送一次极简请求以激活重置计时（自动清理对话，不返回内容）'
                : '发送一次轻量请求验证可用性（自动清理对话，不返回内容）'
            )}" ${isWaking || data?.refreshing ? 'disabled' : ''}>${
              isWaking ? '请求中...' : hasPendingBucket ? '激活计时' : '触发请求'
            }</button>`
        : '';

      return `<div class="agy-pool">
        <div class="agy-pool-head">
          <div class="agy-pool-head-left">
            <span class="agy-pool-name">${escapeHtml(formatPoolTitle(group.name))}</span>
            ${summary ? `<span class="agy-pool-models" title="${escapeHtml(group.description || '')}">${escapeHtml(summary)}</span>` : ''}
          </div>
          ${pingBtnHtml}
        </div>
        <div class="agy-pool-body">${bucketsHtml}${renderWakeupStatusHtml(wakeRecord)}</div>
      </div>`;
    })
    .join('')}</div>`;
}

export function renderOverviewHtml(state) {
  if (state?.forbidden) return '';
  const data = state.currentData;
  const selectedId = state.selectedProfileId || data?.id || 'primary';
  const isRefreshing = Boolean(state.refreshingProfileIds?.has(selectedId));
  const isUnavailable = data?.status === 'unauthenticated' || data?.status === 'ineligible';
  const isPrimary =
    data && typeof data.isPrimary === 'boolean' ? data.isPrimary : selectedId === 'primary';
  const activeModel = data?.activeModel || 'Orchestrator (Neon)';
  const planBadge = resolveProfilePlanBadge(data);
  const agentBadge = getAgentStatusBadge(data?.agentSummary);
  const pollMinutes = Math.max(1, Math.round((data?.pollIntervalSec || 300) / 60));

  const poolsHtml = renderPoolCardsHtml(data, state.detailsData?.history?.buckets, {
    showBurnRate: false,
    isLoading: state.isLoading,
    wakingPoolKeys: state.wakingPoolKeys,
  });

  const creditsVal =
    typeof data?.credits?.remainingCredits === 'number' ? `${data.credits.remainingCredits} 点` : '--';
  const g1Status = data?.useG1Credits ? '兜底开' : '兜底关';
  const items = buildModelItems(data?.availableModels, activeModel, data?.groups);
  const liveCount = Array.isArray(data?.availableModels) ? data.availableModels.length : 0;
  const availFamilyCount = items.filter((m) => m.available).length;
  const modelGlanceVal =
    liveCount > 0 ? `${availFamilyCount}/${items.length} 系列 (${liveCount})` : '同步中...';
  const agSum = data?.agentSummary;
  const convGlanceVal = agSum
    ? `${agSum.conversationCount} 个 · ${agSum.totalSizeText || formatBytes(agSum.totalSizeBytes)}`
    : '同步中...';
  const thirdGlanceLabel = !isPrimary && (agSum?.conversationCount || 0) === 0 ? '隔离目录' : '会话存储';
  const thirdGlanceVal = !isPrimary && (agSum?.conversationCount || 0) === 0 ? '独立生效' : convGlanceVal;

  const glanceHtml = isUnavailable
    ? `<div class="agy-glance-wrap agy-glance-minimal" data-action="open-detail" role="button" tabindex="0" aria-label="进入 Antigravity 控制面板">
         <div class="agy-glance-foot"><span>管理多账号 Profile · 配置与详情</span><span>进入控制面板 →</span></div>
       </div>`
    : `<div class="agy-glance-wrap" data-action="open-detail" role="button" tabindex="0" aria-label="进入 Antigravity 控制面板">
         <div class="agy-glance-grid">
           <div class="agy-glance-item"><span class="agy-glance-label">AI Credits</span><span class="agy-glance-val">${escapeHtml(`${creditsVal} · ${g1Status}`)}</span></div>
           <div class="agy-glance-item"><span class="agy-glance-label">支持模型</span><span class="agy-glance-val">${escapeHtml(modelGlanceVal)}</span></div>
           <div class="agy-glance-item"><span class="agy-glance-label">${escapeHtml(thirdGlanceLabel)}</span><span class="agy-glance-val">${escapeHtml(thirdGlanceVal)}</span></div>
         </div>
         <div class="agy-glance-foot"><span>燃尽曲线 · 默认模型切换 · 多账号管理</span><span>进入控制面板 →</span></div>
       </div>`;

  return `
    <section class="agy-card" aria-label="Antigravity Overview">
      <div class="agy-head agy-overview-clickable" data-action="open-detail">
        <div class="agy-title-wrap">
          <div class="agy-title-row">
            <h2 class="agy-title">${ICONS.sparkle}<span>Antigravity</span></h2>
            <span class="agy-badge ${planBadge.badgeClass}" title="${escapeHtml(planBadge.title)}">${escapeHtml(planBadge.label)}</span>
            ${
              isPrimary && !isUnavailable
                ? `<span class="agy-badge ${agentBadge.badgeClass}" title="本地 Agent 状态">
                     <span class="agy-dot ${agentBadge.dotClass} ${agentBadge.pulse ? 'agy-dot-pulse' : ''}" aria-hidden="true"></span>
                     <span>${escapeHtml(agentBadge.text)}</span>
                   </span>`
                : !isPrimary
                  ? `<span class="agy-badge agy-badge-info" title="独立隔离 Profile">${escapeHtml(data?.label || '隔离 Profile')}</span>`
                  : ''
            }
          </div>
          ${renderSubtitle(state, data, `每 ${pollMinutes} 分钟同步`, {
            includeEmail: true,
            activeModel: isUnavailable ? '' : activeModel,
          })}
        </div>
        <div class="agy-actions">
          ${renderSwitchAndRefreshButtons(isRefreshing, data, state)}
          <button type="button" class="agy-btn agy-btn-primary agy-btn-detail" id="agy-open-detail-btn" data-action="open-detail">
            <span>详情</span><span aria-hidden="true">›</span>
          </button>
        </div>
      </div>
      ${renderProfileSwitcherHtml(state)}
      ${poolsHtml}
      ${glanceHtml}
    </section>
  `;
}

export function renderDetailHtml(state) {
  if (state?.forbidden) return '';
  const data = state.detailsData?.usage || state.currentData;
  const selectedId = state.selectedProfileId || data?.id || 'primary';
  const isRefreshing = Boolean(state.refreshingProfileIds?.has(selectedId));
  const isUnavailable = data?.status === 'unauthenticated' || data?.status === 'ineligible';
  const isPrimary =
    data && typeof data.isPrimary === 'boolean' ? data.isPrimary : selectedId === 'primary';
  const activeModel = data?.activeModel || 'Orchestrator (Neon)';
  const accountEmail = data?.accountEmail || '';
  const planBadge = resolveProfilePlanBadge(data);
  const agentBadge = getAgentStatusBadge(state.detailsData?.agents?.summary || data?.agentSummary);
  const useG1Credits = Boolean(data?.useG1Credits);
  const creditsVal =
    typeof data?.credits?.remainingCredits === 'number' ? `${data.credits.remainingCredits} 点` : '--';

  const pctMap = extractLivePctMap(data?.groups);
  const fmtPct = (k) => (pctMap[k] !== undefined ? `${pctMap[k].toFixed(1)}%` : '--');
  const agentsSummary = state.detailsData?.agents?.summary || data?.agentSummary;
  const convText = agentsSummary
    ? `${agentsSummary.conversationCount} 个 (${agentsSummary.totalSizeText || formatBytes(agentsSummary.totalSizeBytes)})`
    : '同步中...';
  const emailBadgeHtml = accountEmail
    ? `<span class="agy-badge agy-badge-account" title="当前登录账号：${escapeHtml(accountEmail)}">${ICONS.account}<span class="agy-badge-account-text">${escapeHtml(accountEmail)}</span></span>`
    : '';
  const pollMins = Math.max(1, Math.round((data?.pollIntervalSec || 300) / 60));

  const heroHtml = `
    <section class="agy-card" aria-label="Antigravity 控制面板">
      <div class="agy-detail-topbar">
        <button type="button" class="agy-btn" id="agy-back-btn" data-action="close-detail">← 返回概览</button>
        <div class="agy-actions">${renderSwitchAndRefreshButtons(isRefreshing, data, state)}</div>
      </div>
      ${renderProfileSwitcherHtml(state)}
      <div class="agy-title-wrap">
        <div class="agy-title-row">
          <h2 class="agy-title">${ICONS.sparkle}<span>Antigravity 控制面板</span></h2>
          <span class="agy-badge ${planBadge.badgeClass}" title="${escapeHtml(planBadge.title)}">${escapeHtml(planBadge.label)}</span>
          ${!isPrimary ? `<span class="agy-badge agy-badge-info">${escapeHtml(data?.label || '隔离 Profile')}</span>` : ''}
          ${emailBadgeHtml}
          ${
            isPrimary && !isUnavailable
              ? `<span class="agy-badge ${agentBadge.badgeClass}" title="本地 Agent 状态">
                   <span class="agy-dot ${agentBadge.dotClass} ${agentBadge.pulse ? 'agy-dot-pulse' : ''}" aria-hidden="true"></span>
                   <span>${escapeHtml(agentBadge.text)}</span>
                 </span>`
              : ''
          }
        </div>
        ${renderSubtitle(state, data, `每 ${pollMins} 分钟自动采集`, { includeEmail: false })}
      </div>
      ${
        isUnavailable
          ? ''
          : `<div class="agy-kpi-grid">
               <div class="agy-kpi-box"><span class="agy-kpi-label">Gemini Models</span><span class="agy-kpi-val">${escapeHtml(fmtPct('gemini-5h'))} / ${escapeHtml(fmtPct('gemini-weekly'))}</span><span class="agy-kpi-sub">5 小时余量 / 每周余量</span></div>
               <div class="agy-kpi-box"><span class="agy-kpi-label">Claude &amp; GPT</span><span class="agy-kpi-val">${escapeHtml(fmtPct('3p-5h'))} / ${escapeHtml(fmtPct('3p-weekly'))}</span><span class="agy-kpi-sub">5 小时余量 / 每周余量</span></div>
               <div class="agy-kpi-box"><span class="agy-kpi-label">AI Credits · 默认模型</span><span class="agy-kpi-val">${escapeHtml(creditsVal)}</span><span class="agy-kpi-sub">${escapeHtml(`${useG1Credits ? '兜底已开' : '兜底已关'} · ${activeModel}`)}</span></div>
               <div class="agy-kpi-box"><span class="agy-kpi-label">${isPrimary ? 'Agent 与本地会话' : '隔离存储统计'}</span><span class="agy-kpi-val">${escapeHtml(isPrimary ? agentBadge.text : '独立 HOME')}</span><span class="agy-kpi-sub">${escapeHtml(convText)}</span></div>
             </div>`
      }
    </section>
  `;

  return `
    <div class="agy-stack">
      ${heroHtml}
      ${renderChartSection(state, data, renderPoolCardsHtml)}
      ${renderCreditsAndModelsSection(state, data)}
      ${renderAgentsAndStorageSection(state, data)}
      ${renderProfileManagementSection(state, {
        isProfileAuthenticated,
        isProfileSameAsPrimary,
        resolveProfileStatusVisual,
      })}
    </div>
  `;
}
