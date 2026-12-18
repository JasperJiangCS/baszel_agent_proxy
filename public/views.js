import {
  bucketLabel,
  bucketOrder,
  escapeHtml,
  extractLivePctMap,
  formatBytes,
  formatChartAxisTime,
  formatDurationMinutes,
  formatModelSummary,
  formatPercent,
  formatPoolTitle,
  formatRelativeTime,
  formatResetTime,
  formatTtlText,
  getBarColor,
  getBucketAnalyticsKey,
  isBucketResetPending,
  isThirdPartyGroup,
} from './api.js';
import {
  buildGroupedModelOptions,
  buildModelItems,
  getAgentStatusBadge,
  inferPlanBadge,
} from './models.js';

export const ICONS = {
  sparkle: `<svg class="agy-title-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.9 4.7L18.6 9.6l-4.7 1.9L12 16.2l-1.9-4.7L5.4 9.6l4.7-1.9L12 3z"></path></svg>`,
  account: `<svg class="agy-badge-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle></svg>`,
  switchAccount: `<svg class="agy-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 3h5v5"></path><path d="M8 3H3v5"></path><path d="M12 22v-8.3a4 4 0 0 0-1.172-2.872L3 3"></path><path d="m15 9 6-6"></path></svg>`,
  refresh: (spinning) =>
    `<svg class="agy-btn-icon ${spinning ? 'agy-spin' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"></path><path d="M3 3v5h5"></path><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"></path><path d="M16 16h5v5"></path></svg>`,
  spinner: `<svg class="agy-btn-icon agy-spin agy-modal-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>`,
  checkCircle: `<svg class="agy-success-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="m9 12 2 2 4-4"></path></svg>`,
};

const ERROR_TEXT_URL_RE = /(https?:\/\/[^\s<>"']+)/g;

/**
 * 渲染错误文本：转义后把其中的 URL 变成可点击链接。
 * Google 的验证链接很长且带 plt 票据，纯文本展示既点不动也容易被截断。
 */
export function renderErrorText(text, { linkLabel = '打开验证链接' } = {}) {
  const raw = String(text ?? '');
  if (!raw) return '';
  return raw
    .split(ERROR_TEXT_URL_RE)
    .map((part, index) => {
      if (index % 2 === 1) {
        return `<a class="agy-inline-link" href="${escapeHtml(part)}" target="_blank" rel="noopener noreferrer">${escapeHtml(linkLabel)}</a>`;
      }
      return escapeHtml(part).replace(/\r?\n/g, '<br>');
    })
    .join('');
}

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
    const isLoc = isLocationIneligible(data);
    return {
      label: isLoc ? '地区受限' : '账号受限',
      title: data?.lastError || '当前账号暂不符合 Antigravity 使用资格',
      badgeClass: 'agy-badge-warn',
    };
  }
  if (data?.status === 'error') {
    return {
      label: '采集异常',
      title: data?.lastError || '获取额度失败',
      badgeClass: 'agy-badge-danger',
    };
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
        mgrSubText: `${
          profile?.accountEmail ? `${profile.accountEmail} · ` : ''
        }登录凭证已过期或被撤销，请重新授权`,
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
      mgrSubText: `${
        profile?.accountEmail ? `${profile.accountEmail} · ` : ''
      }同步异常（${profile.lastError}）`,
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
      mgrSubText: `${profile?.accountEmail ? `${profile.accountEmail} · ` : ''}采集异常（${
        profile?.lastError || '未知错误'
      }）`,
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
  const scrollableClass = profiles.length > 3 ? 'is-scrollable' : '';

  const tabsHtml = profiles
    .map((p) => {
      const isSelected = p.id === selectedId;
      const vis = resolveProfileStatusVisual(p);
      const pctHtml = vis.pctMuted
        ? `<span class="agy-profile-tab-pct is-muted">${escapeHtml(vis.pctText)}</span>`
        : `<span class="agy-profile-tab-pct" style="color: ${vis.pctColor};">${escapeHtml(vis.pctText)}</span>`;
      const titleAttr = vis.title ? ` title="${escapeHtml(vis.title)}"` : '';

      return `
        <button
          type="button"
          role="tab"
          aria-selected="${isSelected ? 'true' : 'false'}"
          class="agy-profile-tab ${isSelected ? 'is-active' : ''}"
          data-action="select-profile"
          data-value="${escapeHtml(p.id)}"${titleAttr}
        >
          <span class="agy-profile-tab-top">
            <span class="agy-profile-tab-left">
              <span class="agy-dot ${vis.dotClass}" aria-hidden="true"></span>
              <span class="agy-profile-tab-label">${escapeHtml(p.label || p.id)}</span>
            </span>
            ${pctHtml}
          </span>
          <span class="agy-profile-tab-sub">${escapeHtml(vis.subText)}</span>
        </button>
      `;
    })
    .join('');

  return `
    <div class="agy-profile-bar ${scrollableClass}" role="tablist" aria-label="切换账号 Profile">
      ${tabsHtml}
    </div>
  `;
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
      return `<div class="agy-subtitle agy-subtitle-warn">${escapeHtml(
        `${emailPrefix}登录凭证已过期或被撤销，请重新授权`
      )}</div>`;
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

function isProfileSameAsPrimary(profile, profiles) {
  if (!profile || profile.isPrimary) return false;
  const primary = Array.isArray(profiles) ? profiles.find((p) => p && p.isPrimary) : null;
  if (!primary || !isProfileAuthenticated(primary) || !isProfileAuthenticated(profile)) {
    return false;
  }
  if (profile.sharedWithProfileId === primary.id) return true;
  const pEmail = typeof primary.accountEmail === 'string' ? primary.accountEmail.trim().toLowerCase() : '';
  const sEmail = typeof profile.accountEmail === 'string' ? profile.accountEmail.trim().toLowerCase() : '';
  return Boolean(pEmail && sEmail && pEmail === sEmail);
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
    ? `<button type="button" class="agy-btn" id="agy-promote-btn" data-action="profile-promote" data-value="${escapeHtml(
        data.id
      )}" title="复用此账号的 OAuth 凭证直接切换为主账号，无需重新登录" ${
        isBusy ? 'disabled' : ''
      }>${isPromotingThis ? '切换中...' : '设为主号'}</button>`
    : '';

  return `
    ${promoteBtnHtml}
    <button type="button" class="agy-btn" id="agy-switch-btn" data-action="open-switch" ${
      isPromotingAny ? 'disabled' : ''
    }>
      ${ICONS.switchAccount}
      <span>${isUnauth ? '登录账号' : '切换账号'}</span>
    </button>
    <button type="button" class="agy-btn" id="agy-refresh-btn" data-action="refresh" ${
      isRefreshing || isPromotingAny ? 'disabled' : ''
    }>
      ${ICONS.refresh(isRefreshing)}
      <span>${isRefreshing ? '刷新中' : '刷新'}</span>
    </button>
  `;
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

function renderPoolCardsHtml(
  data,
  analyticsBuckets,
  { showBurnRate = false, isLoading = false, wakingPoolKeys = null } = {}
) {
  if (data?.status === 'unauthenticated') {
    const label = data?.label || '此账号';
    if (data?.errorKind === 'expired') {
      const emailPrefix = data?.accountEmail ? `账号 ${data.accountEmail}：` : '';
      return `
        <div class="agy-unauth-box is-warn">
          <div class="agy-unauth-title">「${escapeHtml(label)}」登录已过期</div>
          <div class="agy-unauth-desc">${renderErrorText(
            `${emailPrefix}${data?.lastError || '登录凭证已过期或被撤销，请重新完成 Google OAuth 授权。'}`
          )}</div>
          <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" data-action="open-switch">
            ${ICONS.switchAccount}
            <span>重新登录授权</span>
          </button>
        </div>
      `;
    }
    const desc = data?.isPrimary
      ? '完成 Google OAuth 授权后，即可同步额度与燃尽曲线预测。'
      : '该 Profile 使用独立隔离目录（HOME），授权登录不会覆盖或影响主账号的会话与凭证。';
    return `
      <div class="agy-unauth-box">
        <div class="agy-unauth-title">「${escapeHtml(label)}」尚未登录 Google 账号</div>
        <div class="agy-unauth-desc">${escapeHtml(desc)}</div>
        <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" data-action="open-switch">
          ${ICONS.switchAccount}
          <span>登录此账号</span>
        </button>
      </div>
    `;
  }

  if (data?.status === 'ineligible') {
    const label = data?.label || '此账号';
    const isLoc = isLocationIneligible(data);
    return `
      <div class="agy-unauth-box is-warn">
        <div class="agy-unauth-title">「${escapeHtml(label)}」暂不支持 Antigravity</div>
        <div class="agy-unauth-desc">${renderErrorText(
          data?.lastError || '当前账号暂不符合 Antigravity 使用资格。'
        )}</div>
        <div class="agy-unauth-actions">
          ${
            isLoc
              ? '<a class="agy-btn agy-btn-primary" href="https://policies.google.com/country-association-form" target="_blank" rel="noopener noreferrer">申请更改 Google 账号地区 ↗</a>'
              : ''
          }
          <button type="button" class="agy-btn ${isLoc ? '' : 'agy-btn-primary'}" data-action="refresh">重新检测</button>
          <button type="button" class="agy-btn" data-action="open-switch">更换账号</button>
        </div>
      </div>
    `;
  }

  const groups = Array.isArray(data?.groups) ? data.groups : [];
  const etaSummary = data?.etaSummary || null;

  if (groups.length === 0) {
    if (isLoading) {
      return `<div class="agy-empty">正在从 agy CLI 拉取最新额度，请稍候...</div>`;
    }
    if (data?.lastError) {
      return `
        <div class="agy-unauth-box is-danger">
          <div class="agy-unauth-title">「${escapeHtml(data?.label || '此账号')}」额度获取失败</div>
          <div class="agy-unauth-desc">${renderErrorText(data.lastError)}</div>
          <div class="agy-unauth-actions">
            <button type="button" class="agy-btn agy-btn-primary" data-action="refresh">重试刷新</button>
            <button type="button" class="agy-btn" data-action="open-switch">切换账号</button>
          </div>
        </div>
      `;
    }
    return `<div class="agy-empty">暂未获取到额度数据</div>`;
  }

  return `<div class="agy-grid">${groups
    .map((group) => {
      const buckets = [...(group.buckets || [])].sort((a, b) => bucketOrder(a) - bucketOrder(b));
      const summary = formatModelSummary(group);
      const poolKey = isThirdPartyGroup(group) ? '3p' : 'gemini';
      const hasPendingBucket = buckets.some((b) => isBucketResetPending(b, data?.fetchedAt));
      const profileId = data?.id || 'primary';
      const isWaking = Boolean(wakingPoolKeys?.has(`${profileId}:${poolKey}`));
      const wakeRecord = data?.wakeup?.[poolKey] || null;
      const canWake = Boolean(data?.authenticated && data?.status !== 'unauthenticated' && data?.status !== 'ineligible');

      const bucketsHtml = buckets
        .map((bucket) => {
          const { pct, text } = formatPercent(bucket.remaining_fraction);
          const color = getBarColor(pct);
          const resetText = formatResetTime(bucket.reset_time, pct, {
            window: bucket.window,
            fetchedAt: data?.fetchedAt,
            remainingFraction: bucket.remaining_fraction,
          });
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

          return `
            <div class="agy-bucket">
              <div class="agy-bucket-top">
                <span class="agy-bucket-label">${escapeHtml(bucketLabel(bucket))}</span>
                <span class="agy-bucket-pct" style="color: ${color};">${escapeHtml(text)}</span>
              </div>
              <div class="agy-track">
                <div class="agy-fill" style="width: ${pct.toFixed(1)}%; background: ${color};"></div>
              </div>
              <div class="agy-bucket-reset">
                <span>${escapeHtml(resetText)}</span>
                ${etaHtml}
              </div>
            </div>
          `;
        })
        .join('');

      const wakeupStatusHtml = renderWakeupStatusHtml(wakeRecord);

      const pingBtnHtml = canWake
        ? `<button
             type="button"
             class="agy-btn agy-btn-sm agy-pool-ping-btn${hasPendingBucket ? ' is-highlight' : ''}"
             data-action="wakeup-pool"
             data-value="${poolKey}"
             title="${escapeHtml(
               hasPendingBucket
                 ? '发送一次极简请求以激活重置计时（自动清理对话，不返回内容）'
                 : '发送一次轻量请求验证可用性（自动清理对话，不返回内容）'
             )}"
             ${isWaking || data?.refreshing ? 'disabled' : ''}
           >${isWaking ? '请求中...' : hasPendingBucket ? '激活计时' : '触发请求'}</button>`
        : '';

      return `
        <div class="agy-pool">
          <div class="agy-pool-head">
            <div class="agy-pool-head-left">
              <span class="agy-pool-name">${escapeHtml(formatPoolTitle(group.name))}</span>
              ${
                summary
                  ? `<span class="agy-pool-models" title="${escapeHtml(group.description || '')}">${escapeHtml(summary)}</span>`
                  : ''
              }
            </div>
            ${pingBtnHtml}
          </div>
          <div class="agy-pool-body">${bucketsHtml}${wakeupStatusHtml}</div>
        </div>
      `;
    })
    .join('')}</div>`;
}

export function renderOverviewHtml(state) {
  const data = state.currentData;
  const selectedId = state.selectedProfileId || data?.id || 'primary';
  const isRefreshing = Boolean(state.refreshingProfileIds?.has(selectedId));
  const isUnauth = data?.status === 'unauthenticated';
  const isIneligible = data?.status === 'ineligible';
  const isUnavailable = isUnauth || isIneligible;
  const isPrimary = data ? Boolean(data.isPrimary) : true;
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
    typeof data?.credits?.remainingCredits === 'number'
      ? `${data.credits.remainingCredits} 点`
      : '--';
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
    ? `
      <div class="agy-glance-wrap agy-glance-minimal" data-action="open-detail" role="button" tabindex="0" aria-label="进入 Antigravity 控制面板">
        <div class="agy-glance-foot">
          <span>管理多账号 Profile · 配置与详情</span>
          <span>进入控制面板 →</span>
        </div>
      </div>
    `
    : `
      <div class="agy-glance-wrap" data-action="open-detail" role="button" tabindex="0" aria-label="进入 Antigravity 控制面板">
        <div class="agy-glance-grid">
          <div class="agy-glance-item">
            <span class="agy-glance-label">AI Credits</span>
            <span class="agy-glance-val">${escapeHtml(`${creditsVal} · ${g1Status}`)}</span>
          </div>
          <div class="agy-glance-item">
            <span class="agy-glance-label">支持模型</span>
            <span class="agy-glance-val">${escapeHtml(modelGlanceVal)}</span>
          </div>
          <div class="agy-glance-item">
            <span class="agy-glance-label">${escapeHtml(thirdGlanceLabel)}</span>
            <span class="agy-glance-val">${escapeHtml(thirdGlanceVal)}</span>
          </div>
        </div>
        <div class="agy-glance-foot">
          <span>燃尽曲线 · 默认模型切换 · 多账号管理</span>
          <span>进入控制面板 →</span>
        </div>
      </div>
    `;

  return `
    <section class="agy-card" aria-label="Antigravity Overview">
      <div class="agy-head agy-overview-clickable" data-action="open-detail">
        <div class="agy-title-wrap">
          <div class="agy-title-row">
            <h2 class="agy-title">
              ${ICONS.sparkle}
              <span>Antigravity</span>
            </h2>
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
            <span>详情</span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      </div>
      ${renderProfileSwitcherHtml(state)}
      ${poolsHtml}
      ${glanceHtml}
    </section>
  `;
}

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

function renderChartSection(state, data) {
  if (data?.status === 'unauthenticated' || data?.status === 'ineligible') {
    return `
      <section class="agy-card" aria-label="账号状态引导">
        ${renderPoolCardsHtml(data, null, { showBurnRate: false, isLoading: state.isLoading })}
      </section>
    `;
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

  const tickFractions = [0, 0.333, 0.666, 1];
  const xLabelsHtml = tickFractions
    .map((f, idx) => {
      const ts = minT + spanMs * f;
      const anchor = idx === 0 ? 'start' : idx === tickFractions.length - 1 ? 'end' : 'middle';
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
      ${renderPoolCardsHtml(data, history?.buckets, {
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
                    return `<button
                      type="button"
                      class="agy-variant-btn ${isVarActive ? 'is-active' : ''}"
                      data-action="set-model"
                      data-value="${escapeHtml(v.label)}"
                      aria-pressed="${isVarActive ? 'true' : 'false'}"
                      title="点击设为默认：${escapeHtml(v.label)}"
                      ${state.isSavingSettings ? 'disabled' : ''}
                    >${escapeHtml(v.shortLabel)}${isVarActive ? ' ✓' : ''}</button>`;
                  })
                  .join('')}</div>`
              : '';

          const cardAttrs = item.available
            ? ''
            : `data-action="toggle-model-detail" data-value="${escapeHtml(item.id)}"`;

          return `
            <div class="agy-model-card ${item.available ? (item.isDefault ? 'is-default' : '') : 'is-disabled'}" ${cardAttrs}>
              <div class="agy-model-top">
                <div class="agy-model-name-wrap">
                  <span class="agy-dot ${dotClass}" aria-hidden="true"></span>
                  <span class="agy-model-name">${escapeHtml(item.name)}</span>
                  ${statusPills.join('')}
                </div>
                <button
                  type="button"
                  class="agy-info-btn ${severityClass}"
                  data-action="toggle-model-detail"
                  data-value="${escapeHtml(item.id)}"
                  aria-expanded="${isExpanded ? 'true' : 'false'}"
                  aria-label="查看 ${escapeHtml(item.name)} 详情"
                  title="${escapeHtml(tooltipText)}"
                >${iconChar}</button>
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

function renderCreditsAndModelsSection(state, data) {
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
  const autoPools = Array.isArray(wakeupCfg.pools) ? wakeupCfg.pools : ['gemini'];
  const includesBothPools = autoPools.includes('3p');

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
            <button
              type="button"
              role="switch"
              class="agy-switch"
              id="agy-g1-toggle"
              data-action="toggle-g1"
              aria-checked="${useG1Credits ? 'true' : 'false'}"
              aria-label="AI Credits 超额兜底开关"
              ${state.isSavingSettings ? 'disabled' : ''}
            >
              <span class="agy-switch-thumb"></span>
            </button>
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
          <button
            type="button"
            role="switch"
            class="agy-switch"
            id="agy-auto-weekly-toggle"
            data-action="toggle-auto-weekly-wakeup"
            aria-checked="${autoWeeklyEnabled ? 'true' : 'false'}"
            aria-label="周额度刷新自动激活开关"
            ${state.isSavingWakeupConfig ? 'disabled' : ''}
          >
            <span class="agy-switch-thumb"></span>
          </button>
        </div>
      </div>
      ${renderModelsSection(state, data)}
    </section>
  `;
}

function renderAgentsAndStorageSection(state, data) {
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
          (p) => `
        <div class="agy-proc-item">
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
    ? `<div class="agy-note-box">
         <strong>活跃对话 (${runningConvs.length})：</strong>
         ${runningConvs.slice(0, 3).map((c) => `${escapeHtml(c.title)}（${c.stepCount} 步）`).join('、')}
       </div>`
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
            return `
              <div class="agy-conv-row">
                <div class="agy-conv-main">
                  <div class="agy-conv-title">
                    <span class="agy-dot ${isRun ? 'agy-dot-ok agy-dot-pulse' : 'agy-dot-off'}" aria-hidden="true"></span>
                    <span>${escapeHtml(c.title || '(未命名会话)')}</span>
                    ${isRun ? '<span class="agy-badge agy-badge-pro agy-pill-sm">运行中</span>' : ''}
                  </div>
                  <div class="agy-conv-meta">
                    ${escapeHtml(`${c.stepCount ? `${c.stepCount} 步 · ` : ''}${c.modified || '-'}${c.workspace ? ` · ${c.workspace}` : ''}`)}
                  </div>
                </div>
                <div class="agy-conv-size">${escapeHtml(c.sizeText || '-')}</div>
              </div>
            `;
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

function renderProfileManagementSection(state) {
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
        rightHtml = `
          <div class="agy-inline-form">
            <input
              type="text"
              class="agy-input agy-input-sm agy-rename-input"
              id="agy-rename-input-${escapeHtml(p.id)}"
              data-profile-id="${escapeHtml(p.id)}"
              value="${escapeHtml(p.label || p.id)}"
              maxlength="24"
              placeholder="输入新名称"
              ${isMgmtBusy ? 'disabled' : ''}
            />
            <button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-action="profile-rename-submit" data-value="${escapeHtml(p.id)}" ${
              isMgmtBusy ? 'disabled' : ''
            }>保存</button>
            <button type="button" class="agy-btn agy-btn-sm" data-action="profile-rename-cancel" ${
              isMgmtBusy ? 'disabled' : ''
            }>取消</button>
          </div>
        `;
      } else if (isDeleting) {
        rightHtml = `
          <div class="agy-inline-confirm">
            <span class="agy-confirm-text">确认删除此隔离目录？</span>
            <button type="button" class="agy-btn agy-btn-danger agy-btn-sm" data-action="profile-delete-confirm" data-value="${escapeHtml(p.id)}" ${
              isMgmtBusy ? 'disabled' : ''
            }>确认删除</button>
            <button type="button" class="agy-btn agy-btn-sm" data-action="profile-delete-cancel" ${
              isMgmtBusy ? 'disabled' : ''
            }>取消</button>
          </div>
        `;
      } else {
        const authBtnLabel = authed ? '换号' : p.errorKind === 'expired' ? '重登' : '登录';
        const promoteActionHtml =
          !p.isPrimary && authed && p.status !== 'ineligible'
            ? isSamePrimary
              ? `<button type="button" class="agy-btn agy-btn-sm" disabled title="宿主机主账号当前已在使用此 Google 账号">当前主号</button>`
              : `<button type="button" class="agy-btn agy-btn-primary agy-btn-sm" data-action="profile-promote" data-value="${escapeHtml(p.id)}" title="复用此账号凭证切换宿主机主账号，无需重新登录" ${
                  isMgmtBusy ? 'disabled' : ''
                }>${isPromotingThis ? '切换中...' : '设为主号'}</button>`
            : '';

        rightHtml = `
          <div class="agy-profile-mgr-actions">
            ${promoteActionHtml}
            <button type="button" class="agy-btn agy-btn-sm" data-action="open-switch-for-profile" data-value="${escapeHtml(p.id)}" ${
              isMgmtBusy ? 'disabled' : ''
            }>${authBtnLabel}</button>
            <button type="button" class="agy-btn agy-btn-sm" data-action="profile-rename-open" data-value="${escapeHtml(p.id)}" ${
              isMgmtBusy ? 'disabled' : ''
            }>重命名</button>
            ${
              !p.isPrimary
                ? `<button type="button" class="agy-btn agy-btn-danger-outline agy-btn-sm" data-action="profile-delete-ask" data-value="${escapeHtml(p.id)}" ${
                    isMgmtBusy ? 'disabled' : ''
                  }>删除</button>`
                : ''
            }
          </div>
        `;
      }

      const rowClasses = ['agy-profile-mgr-row'];
      if (isSelected) rowClasses.push('is-selected');
      if (isShared) rowClasses.push('is-shared');

      return `
        <div class="${rowClasses.join(' ')}">
          <div class="agy-profile-mgr-info">
            <div class="agy-profile-mgr-title">
              <span class="agy-dot ${vis.dotClass}" aria-hidden="true"></span>
              <span>${escapeHtml(p.label || p.id)}</span>
              <span class="agy-badge ${p.isPrimary ? 'agy-badge-pro' : 'agy-badge-muted'} agy-pill-sm">${
                p.isPrimary ? '主账号' : '隔离目录'
              }</span>
              ${
                isShared
                  ? `<span class="agy-badge agy-badge-info agy-pill-sm" title="与「${escapeHtml(sharedLabel)}」为同一 Google 账号，自动共享额度并跳过重复采集，顶部切换条已折叠">与${escapeHtml(sharedLabel)}同步</span>`
                  : ''
              }
              ${isSelected ? '<span class="agy-badge agy-badge-info agy-pill-sm">当前查看</span>' : ''}
            </div>
            <div class="agy-profile-mgr-sub">
              ${escapeHtml(subText)}
            </div>
          </div>
          ${rightHtml}
        </div>
      `;
    })
    .join('');

  const addFooterHtml = state.addingProfile
    ? `
      <div class="agy-inline-form agy-add-profile-form">
        <input
          type="text"
          class="agy-input"
          id="agy-add-profile-input"
          maxlength="24"
          placeholder="输入新 Profile 名称（如：工作号）"
          ${isMgmtBusy ? 'disabled' : ''}
        />
        <div class="agy-inline-form-btns">
          <button type="button" class="agy-btn agy-btn-primary" id="agy-add-profile-submit" data-action="profile-add-submit" ${
            isMgmtBusy ? 'disabled' : ''
          }>${state.isMutatingProfile ? '创建中...' : '创建'}</button>
          <button type="button" class="agy-btn" data-action="profile-add-cancel" ${
            isMgmtBusy ? 'disabled' : ''
          }>取消</button>
        </div>
      </div>
    `
    : profiles.length < maxProfiles
      ? `<div class="agy-profile-mgr-foot">
           <button type="button" class="agy-btn" id="agy-add-profile-btn" data-action="profile-add-open" ${
             isMgmtBusy ? 'disabled' : ''
           }>+ 新增账号 Profile</button>
         </div>`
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

export function renderDetailHtml(state) {
  const data = state.detailsData?.usage || state.currentData;
  const selectedId = state.selectedProfileId || data?.id || 'primary';
  const isRefreshing = Boolean(state.refreshingProfileIds?.has(selectedId));
  const isUnauth = data?.status === 'unauthenticated';
  const isIneligible = data?.status === 'ineligible';
  const isUnavailable = isUnauth || isIneligible;
  const isPrimary = data ? Boolean(data.isPrimary) : true;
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
    ? `<span class="agy-badge agy-badge-account" title="当前登录账号：${escapeHtml(accountEmail)}">
         ${ICONS.account}
         <span class="agy-badge-account-text">${escapeHtml(accountEmail)}</span>
       </span>`
    : '';

  const pollMins = Math.max(1, Math.round((data?.pollIntervalSec || 300) / 60));

  const heroHtml = `
    <section class="agy-card" aria-label="Antigravity 控制面板">
      <div class="agy-detail-topbar">
        <button type="button" class="agy-btn" id="agy-back-btn" data-action="close-detail">← 返回概览</button>
        <div class="agy-actions">
          ${renderSwitchAndRefreshButtons(isRefreshing, data, state)}
        </div>
      </div>
      ${renderProfileSwitcherHtml(state)}
      <div class="agy-title-wrap">
        <div class="agy-title-row">
          <h2 class="agy-title">
            ${ICONS.sparkle}
            <span>Antigravity 控制面板</span>
          </h2>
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
               <div class="agy-kpi-box">
                 <span class="agy-kpi-label">Gemini Models</span>
                 <span class="agy-kpi-val">${escapeHtml(fmtPct('gemini-5h'))} / ${escapeHtml(fmtPct('gemini-weekly'))}</span>
                 <span class="agy-kpi-sub">5 小时余量 / 每周余量</span>
               </div>
               <div class="agy-kpi-box">
                 <span class="agy-kpi-label">Claude &amp; GPT</span>
                 <span class="agy-kpi-val">${escapeHtml(fmtPct('3p-5h'))} / ${escapeHtml(fmtPct('3p-weekly'))}</span>
                 <span class="agy-kpi-sub">5 小时余量 / 每周余量</span>
               </div>
               <div class="agy-kpi-box">
                 <span class="agy-kpi-label">AI Credits · 默认模型</span>
                 <span class="agy-kpi-val">${escapeHtml(creditsVal)}</span>
                 <span class="agy-kpi-sub">${escapeHtml(`${useG1Credits ? '兜底已开' : '兜底已关'} · ${activeModel}`)}</span>
               </div>
               <div class="agy-kpi-box">
                 <span class="agy-kpi-label">${isPrimary ? 'Agent 与本地会话' : '隔离存储统计'}</span>
                 <span class="agy-kpi-val">${escapeHtml(isPrimary ? agentBadge.text : '独立 HOME')}</span>
                 <span class="agy-kpi-sub">${escapeHtml(convText)}</span>
               </div>
             </div>`
      }
    </section>
  `;

  return `
    <div class="agy-stack">
      ${heroHtml}
      ${renderChartSection(state, data)}
      ${renderCreditsAndModelsSection(state, data)}
      ${renderAgentsAndStorageSection(state, data)}
      ${renderProfileManagementSection(state)}
    </div>
  `;
}

export function renderModalHtml(modalState, accountEmail, { canAddProfile = false } = {}) {
  const profileLabel = modalState.profileLabel || '主账号';
  const isPrimary = modalState.isPrimary !== false;
  const currentEmail = modalState.currentEmail || accountEmail || '';
  const verb = currentEmail ? '切换账号' : '登录账号';
  const isCreateMode = Boolean(canAddProfile && modalState.mode === 'create' && modalState.phase !== 'success');

  const modeSegHtml =
    canAddProfile && modalState.phase !== 'success' && !modalState.submitting && !modalState.creating
      ? `
        <div class="agy-seg agy-modal-mode-seg" role="tablist" aria-label="账号操作方式">
          <button type="button" role="tab" aria-selected="${!isCreateMode ? 'true' : 'false'}" class="agy-seg-btn ${
            !isCreateMode ? 'is-active' : ''
          }" data-action="modal-mode" data-value="relogin">${escapeHtml(
            `${currentEmail ? '重登当前' : '登录当前'}（${profileLabel}）`
          )}</button>
          <button type="button" role="tab" aria-selected="${isCreateMode ? 'true' : 'false'}" class="agy-seg-btn ${
            isCreateMode ? 'is-active' : ''
          }" data-action="modal-mode" data-value="create">+ 新增账号 Profile</button>
        </div>
      `
      : '';

  const errorHtml = modalState.error
    ? `<div class="agy-modal-error">${escapeHtml(modalState.error)}</div>`
    : '';

  if (isCreateMode) {
    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">新增账号 Profile</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭" ${
            modalState.creating ? 'disabled' : ''
          }>✕</button>
        </div>
        ${modeSegHtml}
        <div class="agy-modal-meta">
          <div>将创建独立隔离目录（HOME）并立即启动 Google OAuth 授权，<strong>不会影响主账号及其他已有账号</strong>。</div>
        </div>
        <div class="agy-step">
          <div class="agy-step-title">输入新 Profile 名称</div>
          <div class="agy-step-desc">创建并完成授权后，将自动出现在顶部 Profile 切换条与多账号管理列表中：</div>
          <input
            type="text"
            class="agy-input"
            id="agy-modal-new-profile-input"
            maxlength="24"
            placeholder="输入新 Profile 名称（如：副账号 2 / 工作号）"
            value="${escapeHtml(modalState.newProfileLabel || '')}"
            autocomplete="off"
            ${modalState.creating ? 'disabled' : ''}
          />
          ${errorHtml}
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel" ${
            modalState.creating ? 'disabled' : ''
          }>取消</button>
          <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-create-login-btn" data-action="modal-create-and-login" ${
            modalState.creating ? 'disabled' : ''
          }>${modalState.creating ? '创建中...' : '创建并获取授权链接'}</button>
        </div>
      </div>
    `;
  }

  if (modalState.phase === 'loading') {
    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">${escapeHtml(`${verb} · ${profileLabel}`)}</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭">✕</button>
        </div>
        ${modeSegHtml}
        <div class="agy-modal-center">
          ${ICONS.spinner}
          <div class="agy-modal-status-text">正在为「${escapeHtml(profileLabel)}」启动官方无头 OAuth 登录，请稍候...</div>
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel">取消</button>
        </div>
      </div>
    `;
  }

  if (modalState.phase === 'success') {
    const successGuidance = isPrimary
      ? '额度与支持模型列表已同步更新。<strong>新开的 agy / Orca 对话</strong>将自动使用新账号；换号前已经打开的长驻 Orca 会话内存仍持有旧凭证，需新建或重启会话后生效。'
      : '额度与支持模型列表已同步更新。此账号凭证保存在独立隔离目录中，<strong>不会影响主账号的本地 agy / Orca 会话</strong>。';

    return `
      <div class="agy-modal-box">
        <div class="agy-modal-head">
          <h3 class="agy-modal-title">${escapeHtml(`${profileLabel} 登录成功`)}</h3>
          <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-close" aria-label="关闭">✕</button>
        </div>
        <div class="agy-modal-center">
          ${ICONS.checkCircle}
          <div class="agy-modal-email-ok">已登录：${escapeHtml(modalState.newEmail || currentEmail || '完成')}</div>
          <div class="agy-note-box">${successGuidance}</div>
        </div>
        <div class="agy-modal-foot">
          <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-done-btn" data-action="modal-close">完成</button>
        </div>
      </div>
    `;
  }

  const actionBtnHtml = modalState.sessionClosed
    ? `<button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-regen-btn" data-action="modal-regen">重新生成链接</button>`
    : `<button type="button" class="agy-btn" id="agy-modal-regen-btn" data-action="modal-regen" ${
        modalState.submitting ? 'disabled' : ''
      }>重新生成链接</button>
       <button type="button" class="agy-btn agy-btn-primary agy-btn-lg" id="agy-modal-submit-btn" data-action="modal-submit" ${
         modalState.submitting ? 'disabled' : ''
       }>${modalState.submitting ? '验证中...' : '提交完成登录'}</button>`;

  return `
    <div class="agy-modal-box">
      <div class="agy-modal-head">
        <h3 class="agy-modal-title">${escapeHtml(`${verb} · ${profileLabel}`)}</h3>
        <button type="button" class="agy-modal-close" id="agy-modal-close-btn" data-action="modal-cancel" aria-label="关闭" ${
          modalState.submitting ? 'disabled' : ''
        }>✕</button>
      </div>
      ${modeSegHtml}
      <div class="agy-modal-meta">
        <div>目标 Profile：<strong>${escapeHtml(profileLabel)}</strong>（${isPrimary ? '主账号 · 宿主机默认环境' : '隔离目录 · 不影响主账号'}）</div>
        <div>当前状态：<strong>${escapeHtml(currentEmail || '尚未登录')}</strong></div>
        <div>中途取消或超时不会影响任何已登录账号。</div>
        ${
          modalState.expiresAt && !modalState.sessionClosed
            ? `<div>会话状态：<span class="agy-modal-ttl" id="agy-auth-ttl">${escapeHtml(
                formatTtlText(modalState.expiresAt)
              )}</span></div>`
            : ''
        }
      </div>

      <div class="agy-step">
        <div class="agy-step-title">第 1 步 — 在浏览器完成 Google 授权</div>
        <div class="agy-step-desc">点击下方按钮直接唤起浏览器，选择要绑定到「${escapeHtml(profileLabel)}」的 Google 账号并确认授权：</div>
        <div class="agy-step-btns">
          <a class="agy-btn agy-btn-primary agy-btn-lg" href="${escapeHtml(
            modalState.authUrl || '#'
          )}" target="_blank" rel="noopener noreferrer" id="agy-open-oauth-link">打开 Google 授权页 ↗</a>
          <button type="button" class="agy-btn agy-btn-lg" id="agy-copy-oauth-btn" data-action="modal-copy">${
            modalState.copied ? '已复制 ✓' : '复制链接'
          }</button>
        </div>
      </div>

      <div class="agy-step">
        <div class="agy-step-title">第 2 步 — 粘贴授权码或回调链接</div>
        <div class="agy-step-desc">完成授权后，复制官方页面显示的授权码（或完整回调网址）粘贴到下方：</div>
        <input
          type="text"
          class="agy-input"
          id="agy-auth-code-input"
          placeholder="粘贴授权码或完整回调 URL"
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
          ${modalState.submitting || modalState.sessionClosed ? 'disabled' : ''}
        />
        ${errorHtml}
      </div>

      <div class="agy-modal-foot">
        <button type="button" class="agy-btn" id="agy-modal-cancel-btn" data-action="modal-cancel" ${
          modalState.submitting ? 'disabled' : ''
        }>取消</button>
        ${actionBtnHtml}
      </div>
    </div>
  `;
}
