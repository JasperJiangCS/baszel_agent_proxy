import {
  bucketFraction,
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
import { accountMeta, accountRail, badge, poolAction, quotaGrid, quotaMeter, quotaPool, usagePanel } from '../ui/panel.js';
import { kpi } from '../ui/metrics.js';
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
  const fracs = buckets.map(bucketFraction).filter(n => n !== null);
  return fracs.length ? Math.min(...fracs) : null;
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

  return accountRail('agy', state.selectedProfileId, profiles.map(p => {
    const vis = resolveProfileStatusVisual(p);
    return {
      id: p.id, label: p.label || p.id, dot: vis.dotClass.replace('agy-dot-', ''),
      value: vis.pctMuted ? vis.pctText : `余 ${vis.pctText}`, color: vis.pctMuted ? '' : vis.pctColor, subtitle: vis.subText,
      title: vis.title || p.accountEmail, hint: 'Gemini 最低余量',
    };
  }));
}

function renderSubtitle(state, data, pollSuffix, activeModel) {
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
  const identity = data?.accountEmail;
  if (activeModel) parts.push(activeModel);
  parts.push(formatRelativeTime(data?.fetchedAt));

  if (data?.stale && data?.lastError) {
    parts.push(`同步重试中（${data.lastError}）`);
    return accountMeta(identity, parts.join(' · '), true);
  }
  if (data?.refreshing) parts.push('后台同步中');
  if (pollSuffix) parts.push(pollSuffix);
  return accountMeta(identity, parts.join(' · '));
}

function renderAccountTools(data, state) {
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

  return quotaGrid(groups.map((group) => {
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
        const fraction = bucketFraction(bucket);
        const remaining = fraction === null ? null : formatPercent(fraction);
        const resetText = formatResetTime(bucket.reset_time, remaining?.pct, { timerState: bucket.timerState });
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

        return quotaMeter({ label: bucketLabel(bucket), weekly: bucket.window === 'weekly', percent: remaining?.pct,
          text: remaining?.text, timing: escapeHtml(resetText), annotation: etaHtml });
      })
      .join('');

    const pingBtnHtml = canWake ? poolAction({
      action: 'wakeup-pool', value: poolKey, busy: isWaking, disabled: data.refreshing,
      label: hasPendingBucket ? '激活计时' : '触发请求', highlight: hasPendingBucket,
      title: hasPendingBucket ? '发送一次极简请求以激活重置计时（自动清理对话，不返回内容）'
        : '发送一次轻量请求验证可用性（自动清理对话，不返回内容）',
    }) : '';

    return quotaPool({ name: formatPoolTitle(group.name), summary, title: group.description,
      action: pingBtnHtml, body: bucketsHtml + renderWakeupStatusHtml(wakeRecord) });
  }));
}

function overviewStats(data, primary, activeModel, credits) {
  const items = buildModelItems(data?.availableModels, activeModel, data?.groups);
  const live = data?.availableModels?.length || 0;
  const agents = data?.agentSummary;
  const isolated = !primary && !agents?.conversationCount;
  return [
    ['AI Credits', credits, '', data?.useG1Credits ? '兜底开' : '兜底关'],
    ['支持模型', live ? `${items.filter(m => m.available).length}/${items.length} 系列` : '同步中…', '', live ? `${live} 个模型` : ''],
    [isolated ? '隔离目录' : '会话存储', isolated ? '独立生效' : agents ? agents.totalSizeText || formatBytes(agents.totalSizeBytes) : '同步中…', '',
      agents && !isolated ? `${agents.conversationCount} 个会话` : ''],
  ];
}

function detailStats(data, primary, agents, agentBadge, activeModel, credits) {
  const pctMap = extractLivePctMap(data?.groups);
  const pct = k => pctMap[k] !== undefined ? `${pctMap[k].toFixed(1)}%` : '--';
  const convText = agents ? `${agents.conversationCount} 个 (${agents.totalSizeText || formatBytes(agents.totalSizeBytes)})` : '同步中…';
  return `<div class="agy-kpi-grid">
    ${kpi('Gemini Models', `${pct('gemini-5h')} / ${pct('gemini-weekly')}`, '5 小时余量 / 每周余量')}
    ${kpi('Claude & GPT', `${pct('3p-5h')} / ${pct('3p-weekly')}`, '5 小时余量 / 每周余量')}
    ${kpi('AI Credits · 默认模型', credits, `${data?.useG1Credits ? '兜底已开' : '兜底已关'} · ${activeModel}`)}
    ${kpi(primary ? 'Agent 与本地会话' : '隔离存储统计', primary ? agentBadge.text : '独立 HOME', convText)}
  </div>`;
}

function panel(state, detail) {
  if (state?.forbidden) return '';
  const data = (detail && state.detailsData?.usage) || state.currentData;
  const id = state.selectedProfileId || data?.id || 'primary';
  const unavailable = ['unauthenticated', 'ineligible'].includes(data?.status);
  const primary = data?.isPrimary ?? (id === 'primary');
  const activeModel = data?.activeModel || 'Orchestrator (Neon)';
  const plan = resolveProfilePlanBadge(data);
  const agents = (detail && state.detailsData?.agents?.summary) || data?.agentSummary;
  const agent = getAgentStatusBadge(agents);
  const credits = typeof data?.credits?.remainingCredits === 'number' ? `${data.credits.remainingCredits} 点` : '--';
  const sync = Math.max(1, Math.round((data?.pollIntervalSec || 300) / 60));
  const badges = badge(plan.label, plan.badgeClass.replace('agy-badge-', ''), { title: plan.title }) +
    (!primary ? badge(data?.label || '隔离 Profile', 'info') : unavailable ? '' :
      badge(agent.text, agent.badgeClass.replace('agy-badge-', ''), {
        dot: agent.dotClass.replace('agy-dot-', ''), pulse: agent.pulse, title: '本地 Agent 状态',
      }));
  const hero = usagePanel('agy', {
    detail, badges, tools: renderAccountTools(data, state),
    busy: state.refreshingProfileIds?.has(id), disabled: Boolean(state.promotingProfileId),
    subtitle: renderSubtitle(state, data, `每 ${sync} 分钟同步`, unavailable || detail ? '' : activeModel),
    rail: renderProfileSwitcherHtml(state),
    quota: renderPoolCardsHtml(data, state.detailsData?.history?.buckets, {
      showBurnRate: detail, isLoading: state.isLoading, wakingPoolKeys: state.wakingPoolKeys,
    }),
    summary: !detail && !unavailable ? overviewStats(data, primary, activeModel, credits) : null,
    extra: detail && !unavailable ? detailStats(data, primary, agents, agent, activeModel, credits) : '',
  });
  if (!detail) return hero;
  return hero + (unavailable ? '' : renderChartSection(state, data)) + renderCreditsAndModelsSection(state, data) +
    renderAgentsAndStorageSection(state, data) + renderProfileManagementSection(state, {
      isProfileAuthenticated, isProfileSameAsPrimary, resolveProfileStatusVisual,
    });
}

export const renderOverviewHtml = state => panel(state, false);
export const renderDetailHtml = state => panel(state, true);
