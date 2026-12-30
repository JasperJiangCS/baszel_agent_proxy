import {
  escapeHtml,
  formatDurationMinutes,
  formatModelSummary,
  formatPercent,
  formatRelativeTime,
  formatResetTime,
  getBarColor,
} from '../api.js';
import { ICONS, renderWakeupStatusHtml } from '../ui/shared.js';
import {
  compactCount,
  cost,
  count,
  empty,
  kpi,
  renderHistorySection,
  renderModelsSection,
  renderQuotaHistorySection,
  warning,
} from './sections.js';
import { filterAccountsByGroup } from './store.js';

function planLabel(account, data = null) {
  if (data?.planLabel) return data.planLabel;
  return account?.planLabel || '';
}

function formatSubscriptionExpiry(iso, nowMs = Date.now()) {
  if (typeof iso !== 'string' || !iso) return null;
  const expiresMs = Date.parse(iso);
  if (!Number.isFinite(expiresMs) || expiresMs <= 0) return null;
  const d = new Date(expiresMs);
  const now = new Date(nowMs);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const dateShort = `${mm}/${dd}`;
  const dateStr = d.getFullYear() === now.getFullYear() ? dateShort : `${d.getFullYear()}/${dateShort}`;
  const diffMs = expiresMs - nowMs;

  if (diffMs <= 0) {
    return {
      iso,
      text: `${dateStr} 已到期`,
      shortText: '已到期',
      tone: 'danger',
    };
  }
  if (diffMs < 86_400_000) {
    const hours = Math.max(1, Math.ceil(diffMs / 3_600_000));
    return {
      iso,
      text: `${hours} 小时后到期 · ${dateStr}`,
      shortText: `${dateShort} 到期`,
      tone: 'danger',
    };
  }
  const days = Math.ceil(diffMs / 86_400_000);
  if (days <= 3) {
    return {
      iso,
      text: `${days} 天后到期 · ${dateStr}`,
      shortText: `${dateShort} 到期`,
      tone: 'danger',
    };
  }
  if (days <= 7) {
    return {
      iso,
      text: `${days} 天后到期 · ${dateStr}`,
      shortText: `${dateShort} 到期`,
      tone: 'warn',
    };
  }
  return {
    iso,
    text: `${dateStr} 到期（剩 ${days} 天）`,
    shortText: `${dateShort} 到期`,
    tone: 'muted',
  };
}

function renderSubscriptionExpiryBadge(iso) {
  const exp = formatSubscriptionExpiry(iso);
  if (!exp) return '';
  return `<span class="agy-badge agy-badge-${exp.tone}">${time(exp.iso, exp.text)}</span>`;
}

function readEffectiveStatus(account) {
  return (
    account?.effectiveStatus || {
      text: '等待账号同步',
      tone: 'muted',
      dot: 'off',
      recovery: null,
      staleRateLimit: false,
      date: null,
    }
  );
}

function time(iso, text) {
  return `<time datetime="${escapeHtml(iso)}" title="${escapeHtml(new Date(iso).toLocaleString())}">${escapeHtml(text)}</time>`;
}

function cooldown(iso) {
  const minutes = Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
  return time(iso, `预计 ${formatDurationMinutes(minutes)}后结束`);
}

function adminLink(raw, label = '打开 Sub2API ↗', isAdmin = false) {
  if (!isAdmin) return '';
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      /^(localhost\.?|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)
    ) {
      return '';
    }
    return `<a class="agy-btn" href="${escapeHtml(url.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`;
  } catch {
    return '';
  }
}

function renderGroupFilter(session) {
  const groups = Array.isArray(session.groups) ? session.groups : [];
  if (groups.length < 2) return '';
  const totalCount = Array.isArray(session.accounts) ? session.accounts.length : 0;
  const activeKey = session.groupKey || 'all';
  return `<div class="agy-seg agy-sub2api-groups" role="group" aria-label="筛选 Sub2API 分组">
    <button type="button" class="agy-seg-btn ${activeKey === 'all' ? 'is-active' : ''}"
      aria-pressed="${activeKey === 'all'}" data-action="select-sub2api-group" data-value="all">全部 (${totalCount})</button>
    ${groups
      .map(
        (g) => `<button type="button" class="agy-seg-btn ${activeKey === g.key ? 'is-active' : ''}"
          aria-pressed="${activeKey === g.key}" data-action="select-sub2api-group" data-value="${escapeHtml(g.key)}">${escapeHtml(g.name)} (${g.count})</button>`
      )
      .join('')}
  </div>`;
}

function renderAccounts(session) {
  const visible = filterAccountsByGroup(session.accounts, session.groupKey);
  if (visible.length < 2) return '';
  return `<div class="agy-profile-bar ${visible.length > 3 ? 'is-scrollable' : ''}" role="group" aria-label="切换 Sub2API 账号">
    ${visible
      .map((account) => {
        const selected = account.id === session.accountId;
        const status = readEffectiveStatus(account);
        const weekly = Number.isFinite(account.weeklyRemaining)
          ? formatPercent(account.weeklyRemaining / 100)
          : null;
        const age = Date.now() - Date.parse(account.weeklyFetchedAt);
        const stale = Boolean(account.quotaStale || age > 10 * 60_000);
        const quotaHint = weekly
          ? ['主周额度余量', account.weeklyFetchedAt && formatRelativeTime(account.weeklyFetchedAt)]
              .filter(Boolean)
              .join(' · ')
          : '主周额度等待采样';
        const exp = formatSubscriptionExpiry(account.subscriptionExpiresAt);
        const subParts = [
          account.platformDisplayName,
          exp?.shortText,
          account.email || planLabel(account),
          status.text,
        ].filter(Boolean);
        const tabTitle = [
          account.email || account.name,
          exp ? `套餐${exp.text}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return `<button type="button" class="agy-profile-tab ${selected ? 'is-active' : ''}" aria-pressed="${selected}"
          data-action="select-sub2api-account" data-value="${escapeHtml(account.id)}" title="${escapeHtml(tabTitle)}">
          <span class="agy-profile-tab-top">
            <span class="agy-profile-tab-left"><span class="agy-dot agy-dot-${status.dot}" aria-hidden="true"></span>
              <span class="agy-profile-tab-label">${escapeHtml(account.name)}</span></span>
            <span class="agy-profile-tab-pct" ${weekly && !stale ? `style="color: ${getBarColor(weekly.pct)}"` : ''} title="${escapeHtml(quotaHint)}">${weekly?.text ?? '—'}${stale ? ' *' : ''}</span>
          </span>
          <span class="agy-profile-tab-sub">${escapeHtml(subParts.join(' · '))}</span>
        </button>`;
      })
      .join('')}
  </div>`;
}

function renderQuotaWindow(win) {
  const label = win.label || (win.isWeekly ? '每周额度' : '5 小时额度');
  const remaining = Number.isFinite(win.usedPercent)
    ? formatPercent(1 - win.usedPercent / 100)
    : null;
  const resetText = formatResetTime(win.resetAt, remaining?.pct, { timerState: win.timerState });
  const color = remaining && getBarColor(remaining.pct);
  const showTimestamp = win.resetAt && win.timerState !== 'pending' && win.timerState !== 'unknown';
  return { label, remaining, resetText, color, showTimestamp };
}

function renderEtaHtml(pred) {
  if (!pred || !(pred.exhausted || pred.willExhaustBeforeReset === true)) return '';
  const etaLabel = pred.exhausted
    ? '当前周期已耗尽'
    : pred.etaMinutes === 0
      ? '即将耗尽'
      : `预计 ${formatDurationMinutes(pred.etaMinutes)}后用尽（早于重置）`;
  const cls = pred.exhausted || pred.etaMinutes <= 60 ? 'is-danger' : 'is-warn';
  return `<span class="agy-eta-inline ${cls}">${escapeHtml(etaLabel)}</span>`;
}

function renderPoolWakeupButton(session, account, group) {
  if (!session.admin || !account || session.error || session.data?.error || !session.data?.supportsWakeup) {
    return '';
  }
  const hasPending = Array.isArray(group.windows) && group.windows.some((w) => w.timerState === 'pending');
  const wakingThis = Boolean(session.waking && session.wakingPool === group.key);
  const disabled = Boolean(session.waking || session.loading || session.saving);
  const suppressed =
    account?.managedExternally || session.data?.wakeupSuppressedReason === 'managed-by-local-agy';
  const wakeTitle = suppressed
    ? `该账号已在本地 Antigravity 面板纳管，仍可手动向「${group.name || group.key}」池发送轻量测试`
    : hasPending
      ? `向「${group.name || group.key}」池发送轻量请求激活重置计时（不返回内容）`
      : `向「${group.name || group.key}」池发送轻量测试请求验证可用性（不返回内容）`;
  return `<button type="button" class="agy-btn agy-btn-sm agy-pool-ping-btn${hasPending ? ' is-highlight' : ''}"
    data-action="sub2api-wakeup" data-value="${escapeHtml(group.key)}" title="${escapeHtml(wakeTitle)}" ${
      disabled ? 'disabled' : ''
    }>${wakingThis ? '请求中…' : hasPending ? '激活计时' : '触发请求'}</button>`;
}

function renderQuota(session, account) {
  const { accounts, data, loading, error } = session;
  const hasGroups = Array.isArray(data?.quotaGroups) && data.quotaGroups.length > 0;
  const hasWindows = Array.isArray(data?.windows) && data.windows.length > 0;

  if (!hasGroups && !hasWindows) {
    if (loading) return empty('正在读取 Sub2API 额度…');
    if (error) return '';
    return empty(accounts?.length === 0 ? 'Sub2API 中暂无受支持的 OAuth 账号' : '等待 Sub2API 额度同步');
  }

  const predictions = data.quotaPredictions || {};

  if (data.quotaLayout === 'grouped' && hasGroups) {
    const byPool = data.wakeupByPool || {};
    return `<div class="agy-grid">${data.quotaGroups
      .map((group) => {
        const summary = formatModelSummary(group);
        const wakeRecord = byPool[group.key] || null;
        return `<div class="agy-pool">
          <div class="agy-pool-head">
            <div class="agy-pool-head-left">
              <span class="agy-pool-name">${escapeHtml(group.name || group.key)}</span>
              ${summary ? `<span class="agy-pool-models" title="${escapeHtml(group.description || '')}">${escapeHtml(summary)}</span>` : ''}
            </div>
            ${renderPoolWakeupButton(session, account, group)}
          </div>
          <div class="agy-pool-body">${group.windows
            .map((win) => {
              const info = renderQuotaWindow(win);
              const etaHtml = renderEtaHtml(predictions[win.id]);
              return `<div class="agy-bucket">
                <div class="agy-bucket-top"><span class="agy-bucket-label">${escapeHtml(info.label)}</span>
                  <span class="agy-bucket-pct" style="color: ${info.color}">${info.remaining?.text ?? '—'}</span>
                </div>
                <div class="agy-track" role="meter" aria-label="${escapeHtml(info.label)}余量" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${info.remaining ? info.remaining.pct.toFixed(1) : '0'}">
                  <div class="agy-fill" style="width: ${info.remaining ? info.remaining.pct : 0}%; background: ${info.color}"></div>
                </div>
                <div class="agy-bucket-reset"><span>${info.showTimestamp ? time(win.resetAt, info.resetText) : escapeHtml(info.resetText)}</span>${etaHtml}</div>
              </div>`;
            })
            .join('')}${renderWakeupStatusHtml(wakeRecord)}</div>
        </div>`;
      })
      .join('')}</div>`;
  }

  return `<div class="agy-grid">${(data.windows || [])
    .map((win) => {
      const info = renderQuotaWindow(win);
      const etaHtml = renderEtaHtml(predictions[win.id]);
      return `<div class="agy-pool">
        <div class="agy-pool-head"><span class="agy-pool-name">${escapeHtml(info.label)}</span>
          <span class="agy-pool-models">${info.remaining ? `已用 ${formatPercent(win.usedPercent / 100).text}` : '暂无额度数据'}</span>
        </div>
        <div class="agy-pool-body">
          ${
            info.remaining
              ? `<div class="agy-bucket">
                  <div class="agy-bucket-top"><span class="agy-bucket-label">剩余</span>
                    <span class="agy-bucket-pct" style="color: ${info.color}">${info.remaining.text}</span>
                  </div>
                  <div class="agy-track" role="meter" aria-label="${escapeHtml(info.label)}余量" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${info.remaining.pct.toFixed(1)}">
                    <div class="agy-fill" style="width: ${info.remaining.pct}%; background: ${info.color}"></div>
                  </div>
                  <div class="agy-bucket-reset"><span>${info.showTimestamp ? time(win.resetAt, info.resetText) : escapeHtml(info.resetText)}</span>${etaHtml}</div>
                </div>`
              : '<span class="agy-bucket-reset">等待 Sub2API 返回额度</span>'
          }
        </div>
      </div>`;
    })
    .join('')}</div>`;
}

function renderTitle(session, account, detail) {
  const status = readEffectiveStatus(account);
  const heading = `${ICONS.gateway}<span>${detail ? 'Sub2API 控制面板' : 'Sub2API'}</span>`;
  const pLabel = planLabel(account, session.data);
  const subExpiryIso = session.data?.subscriptionExpiresAt ?? account?.subscriptionExpiresAt ?? null;
  const staleNote = status.staleRateLimit ? ' · 网关残留旧限流标记' : '';
  return `<div class="agy-title-wrap">
    <div class="agy-title-row">
      <h2 class="agy-title">${detail ? heading : `<a class="agy-title agy-codex-link" href="/#sub2api" data-action="open-sub2api-detail">${heading}</a>`}</h2>
      ${account?.platformDisplayName ? `<span class="agy-badge agy-badge-muted">${escapeHtml(account.platformDisplayName)}</span>` : ''}
      ${pLabel ? `<span class="agy-badge agy-badge-info">${escapeHtml(pLabel)}</span>` : ''}
      ${renderSubscriptionExpiryBadge(subExpiryIso)}
      ${account ? `<span class="agy-badge agy-badge-${status.tone}"><span class="agy-dot agy-dot-${status.dot}" aria-hidden="true"></span>${escapeHtml(status.text)}</span>` : ''}
    </div>
    <div class="agy-subtitle">${account ? `${escapeHtml(account.name)} · ` : ''}每 5 分钟同步${session.data?.fetchedAt ? ` · ${time(session.data.fetchedAt, formatRelativeTime(session.data.fetchedAt))}` : ''}${session.data?.stale ? ' · 显示上次读取的额度' : ''}${staleNote}</div>
    ${account?.email ? `<div class="agy-codex-email">${escapeHtml(account.email)}</div>` : ''}
  </div>`;
}

function refreshButton(loading) {
  return `<button type="button" class="agy-btn" data-action="refresh-sub2api" ${loading ? 'disabled' : ''}>
    ${ICONS.refresh(loading)}<span>${loading ? '读取中…' : '刷新'}</span></button>`;
}

function wakeupButton(session, account) {
  if (!session.admin || !account || session.error || session.data?.error || !session.data?.supportsWakeup) return '';
  if (session.data?.quotaLayout === 'grouped' && session.data?.quotaGroups?.length > 0) return '';
  const windows = session.data?.windows;
  const hasPending = Array.isArray(windows) && windows.some((w) => w.timerState === 'pending');
  const waking = Boolean(session.waking);
  const disabled = waking || session.loading || session.saving;
  const suppressed =
    account?.managedExternally || session.data?.wakeupSuppressedReason === 'managed-by-local-agy';
  const wakeTitle = suppressed
    ? '该账号已在本地 Antigravity 面板纳管（已自动跳过定期唤醒），仍可手动触发一次轻量测试'
    : hasPending
      ? '发送一次轻量请求以激活重置计时（不返回内容）'
      : '发送一次轻量测试请求验证可用性（不返回内容）';
  return `<button type="button" class="agy-btn${hasPending ? ' agy-pool-ping-btn is-highlight' : ''}"
    data-action="sub2api-wakeup" title="${escapeHtml(wakeTitle)}" ${disabled ? 'disabled' : ''}>${waking ? '请求中…' : hasPending ? '激活计时' : '触发请求'}</button>`;
}

function renderAutoWeekly(session) {
  if (!session.admin || !session.data?.supportsWakeup) return '';
  const enabled = session.data?.wakeupConfig?.enabled ?? true;
  const busy = session.saving || session.waking;
  const suppressedNote =
    session.data?.wakeupSuppressedReason === 'managed-by-local-agy'
      ? '<p class="agy-subtitle agy-subtitle-warn">检测到该邮箱已在本地 Antigravity 面板纳管，已自动跳过 Sub2API 侧的周刷新唤醒，避免重复触发。</p>'
      : '';
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">周额度刷新自动激活</h3>
      <p class="agy-subtitle">仅当 5h 与 7 天额度均为 100% 且尚未开始计时时，随机延迟 2–15 分钟发起 1 次轻量请求激活计时（同账号/池每周最多自动 1 次，不返回内容）。</p>
      ${suppressedNote}
    </div>
    <button type="button" role="switch" class="agy-switch" id="agy-sub2api-auto-weekly-toggle"
      data-action="sub2api-auto-weekly-toggle" aria-checked="${enabled ? 'true' : 'false'}"
      aria-label="Sub2API 周额度刷新自动激活开关" ${busy ? 'disabled' : ''}>
      <span class="agy-switch-thumb"></span>
    </button>
  </div>`;
}

function renderGlance(today) {
  const errors = today?.upstreamErrors ?? 0;
  const items = [
    ['今日请求', compactCount(today?.requests), count(today?.requests), errors > 0 ? `${count(errors)} 次上游错误` : ''],
    ['今日 Token', compactCount(today?.tokens), count(today?.tokens)],
    ['今日费用', cost(today?.standardCost), '按 Sub2API 网关标准价估算'],
  ];
  return `<a class="agy-glance-wrap agy-codex-glance" href="/#sub2api" data-action="open-sub2api-detail">
    <div class="agy-glance-grid">${items
      .map(
        ([label, value, title, note]) => `<div class="agy-glance-item">
          <span class="agy-glance-label">${label}</span><span class="agy-glance-val" title="${escapeHtml(title)}">${escapeHtml(value)}</span>
          ${note ? `<span class="agy-codex-error-count">${note}</span>` : ''}
        </div>`
      )
      .join('')}</div>
    <div class="agy-glance-foot"><span>当前账号经 Sub2API 网关的用量</span><span>进入控制面板 →</span></div>
  </a>`;
}

function renderReset(session) {
  const { supportsReset, resetCredits: credits, resetPending, resetPendingReason, error, listError } =
    session.data || {};
  if (!supportsReset || !session.admin || (!(credits > 0) && !resetPending)) return '';
  const busy = session.saving || session.loading || error || listError;
  const confirm = credits > 0 && session.resetExpectedCredits === credits;
  const isAckable = resetPending && (resetPendingReason === 'unknown' || resetPendingReason === 'balance-stale');
  const confirmAck = isAckable && session.confirmResetAck === session.accountId;
  const pendingNotice = {
    'in-flight': '正在提交重置，请等待结果。',
    unknown: confirmAck
      ? '确认已在 Sub2API 核对过上次重置结果？解除后将重新开放此账号的额度重置按钮。'
      : '上次重置结果未知，已暂停此账号在 Beszel 中的重置。请在 Sub2API 核对。',
    'balance-stale': confirmAck
      ? '确认已在 Sub2API 核对过剩余重置次数？解除后将重新开放此账号的额度重置按钮。'
      : '上次重置已确认，但剩余次数长时间未变化。请在 Sub2API 核对后手动解除暂停。',
    unavailable: '无法读取重置记录，已暂停重置。',
  };
  const description = resetPending
    ? pendingNotice[resetPendingReason] || '上次重置已确认，正在等待剩余次数同步。'
    : confirm
      ? `将消耗 1 次重置次数（剩余 ${count(credits)} 次），立即恢复额度。`
      : `剩余 ${count(credits)} 次重置次数，可立即重置当前额度窗口。`;
  const checkLink = isAckable ? adminLink(session.data.adminUrl, '前往 Sub2API 核对 ↗', session.admin) : '';
  const ackButtons = isAckable
    ? confirmAck
      ? `<button type="button" class="agy-btn agy-btn-primary" data-action="sub2api-reset-ack-confirm" ${busy ? 'disabled' : ''}>确认解除</button>
         <button type="button" class="agy-btn" data-action="sub2api-reset-ack-cancel" ${busy ? 'disabled' : ''}>取消</button>`
      : `${checkLink}<button type="button" class="agy-btn" data-action="sub2api-reset-ack-ask" ${busy ? 'disabled' : ''}>我已核对，解除暂停</button>`
    : checkLink;
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">额度重置</h3>
      <p class="agy-subtitle">${description}</p></div>
    ${
      resetPending
        ? ackButtons
          ? `<div class="agy-actions">${ackButtons}</div>`
          : ''
        : `<div class="agy-actions">
            ${
              confirm
                ? `<button type="button" class="agy-btn agy-btn-primary" data-action="sub2api-reset-confirm" ${busy ? 'disabled' : ''}>确认重置</button>
                   <button type="button" class="agy-btn" data-action="sub2api-reset-cancel" ${busy ? 'disabled' : ''}>取消</button>`
                : `<button type="button" class="agy-btn agy-btn-primary" data-action="sub2api-reset-ask" ${busy ? 'disabled' : ''}>重置额度</button>`
            }
          </div>`
    }
  </div>`;
}

function renderScheduling(session, account) {
  const status = readEffectiveStatus(account);
  const recovery = status.recovery;
  const busy = session.saving || session.loading || session.data?.listError || !session.data;
  const canSchedule = session.admin && typeof account.schedulable === 'boolean';
  const activeBlocks =
    account.status === 'error'
      ? [
          [account.rateLimitUntil, '限流中'],
          [account.pausedUntil, '临时停调'],
          [account.overloadUntil, '过载中'],
        ].filter(([date]) => Date.parse(date) > Date.now())
      : [];
  const errorLink =
    account.status === 'error' && !account.errorMessage
      ? adminLink(session.data?.adminUrl, '查看异常原因 ↗', session.admin)
      : '';
  const recoverLabel = status.staleRateLimit ? '清除旧限流标记' : '恢复账号状态';
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">请求调度</h3>
      <p class="agy-subtitle">并发上限 ${count(account.concurrency)} · ${escapeHtml(status.text)}${
        status.date && !status.staleRateLimit ? ' · ' + cooldown(status.date) : ''
      }${status.staleRateLimit ? ' · 实时额度充足，但网关残留旧限流标记' : ''}</p>
      ${
        account.status === 'error'
          ? warning(account.errorMessage || (errorLink ? 'Sub2API 可查看具体错误。' : '请在 Sub2API 查看具体错误。'))
          : ''
      }
      ${activeBlocks.map(([date, label]) => `<p class="agy-subtitle">${label} · ${cooldown(date)}</p>`).join('')}
      ${session.admin ? '<p class="agy-subtitle">暂停后，Sub2API 将停止向此账号分配新请求。</p>' : ''}
      ${session.admin && recovery ? '<p class="agy-subtitle">恢复操作会清除网关记录的异常、限流、过载和临时停调状态。</p>' : ''}
    </div>
    ${
      session.admin || errorLink
        ? `<div class="agy-actions">
            ${
              session.admin && recovery
                ? `<button type="button" class="agy-btn agy-btn-primary" data-action="sub2api-recover" data-value="${recovery}" ${busy ? 'disabled' : ''}>${recoverLabel}</button>`
                : ''
            }
            ${
              canSchedule
                ? `<button type="button" class="agy-btn" data-action="sub2api-scheduling" ${busy ? 'disabled' : ''}>${
                    account.schedulable ? '暂停接收新请求' : '恢复接收新请求'
                  }</button>`
                : ''
            }
            ${errorLink}
          </div>`
        : ''
    }
  </div>`;
}

function renderPlatformFourthKpi(data) {
  const label = data?.creditLabel || 'Credits';
  if (Array.isArray(data?.aiCredits) && data.aiCredits.length > 0) {
    const firstCredit = data.aiCredits[0];
    const creditText = Number.isFinite(firstCredit?.minimumBalance)
      ? `≥${count(firstCredit.minimumBalance)} 点`
      : '—';
    return kpi(label, creditText, data.plan ? `套餐 ${data.plan}` : 'Sub2API 最低余额快照');
  }
  const credits = data?.credits;
  const creditValue = credits?.unlimited
    ? '不限量'
    : credits?.balance ?? (credits?.hasCredits === false ? '无可用余额' : '—');
  const sub = data?.supportsReset ? `额度重置次数 ${count(data?.resetCredits)}` : data?.planLabel || 'Sub2API 账号快照';
  return kpi(label, creditValue, sub);
}

export function renderSub2ApiHtml(session, { detail = false } = {}) {
  const { accounts, accountId, data, loading, error } = session;
  const account = accounts?.find((entry) => entry.id === accountId);
  const title = renderTitle(session, account, detail);
  const wakeBtn = wakeupButton(session, account);
  const refresh = refreshButton(loading || session.saving || session.waking);
  const back = '<a class="agy-btn" href="/" data-action="close-sub2api-detail">← 返回概览</a>';
  const details =
    '<a class="agy-btn agy-btn-primary agy-btn-detail" href="/#sub2api" data-action="open-sub2api-detail">详情 <span aria-hidden="true">›</span></a>';
  const head = detail
    ? `<div class="agy-detail-topbar">${back}<div class="agy-actions">${adminLink(data?.adminUrl, '打开 Sub2API ↗', session.admin)}${wakeBtn}${refresh}</div></div>`
    : `<div class="agy-head">${title}<div class="agy-actions">${wakeBtn}${refresh}${details}</div></div>`;
  const isGrouped = data?.quotaLayout === 'grouped' && data?.quotaGroups?.length > 0;
  const wakeupStatus =
    !isGrouped && data?.wakeup?.lastStatus
      ? `<div class="agy-codex-wakeup-wrap">${renderWakeupStatusHtml(data.wakeup)}</div>`
      : '';
  const hero = `<section class="agy-card" aria-label="${detail ? 'Sub2API 控制面板' : 'Sub2API 额度'}">
    ${head}
    ${renderGroupFilter(session)}
    ${renderAccounts(session)}
    ${detail ? title : ''}
    ${warning(data?.listError)}${warning(error)}${warning(data?.todayError)}${warning(data?.modelsError)}
    ${renderQuota(session, account)}
    ${wakeupStatus}
    ${
      detail && account
        ? `<div class="agy-kpi-grid">
            ${kpi('今日请求', compactCount(data?.today?.requests), `上游错误 ${count(data?.today?.upstreamErrors)}`, count(data?.today?.requests))}
            ${kpi('今日 Token', compactCount(data?.today?.tokens), '当前账号 · 经 Sub2API 网关', count(data?.today?.tokens))}
            ${kpi('今日费用', cost(data?.today?.standardCost), '按网关标准价估算')}
            ${renderPlatformFourthKpi(data)}
          </div>`
        : ''
    }
    ${detail && account ? renderReset(session) : ''}
    ${detail && account ? renderScheduling(session, account) : ''}
    ${detail && account ? renderAutoWeekly(session) : ''}
    ${detail ? '' : renderGlance(data?.today)}
  </section>`;
  return detail && account
    ? hero + renderQuotaHistorySection(data) + renderHistorySection(session) + renderModelsSection(session)
    : hero;
}
