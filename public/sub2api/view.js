import { segments, settingSwitch } from '../ui/controls.js';
import {
  escapeHtml,
  formatDurationMinutes,
  formatModelSummary,
  formatPercent,
  formatRelativeTime,
  formatResetTime,
  getBarColor,
} from '../api.js';
import { accountMeta, accountRail, badge, poolAction, quotaGrid, quotaMeter, quotaPool, usagePanel } from '../ui/panel.js';
import { renderWakeupStatusHtml } from '../ui/shared.js';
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
import { filterAccountsByGroup, pendingWakeup } from './store.js';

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

function renderGroupFilter(session) {
  const groups = Array.isArray(session.groups) ? session.groups : [];
  if (groups.length < 2) return '';
  const totalCount = Array.isArray(session.accounts) ? session.accounts.length : 0;
  const activeKey = session.groupKey || 'all';
  return segments({ action: 'select-sub2api-group', label: '筛选 Sub2API 分组', selected: activeKey, swipe: true,
    options: [['all', `全部 ${totalCount}`], ...groups.map(g => [g.key, `${g.name} ${g.count}`])] });
}

function renderAccounts(session) {
  const visible = filterAccountsByGroup(session.accounts, session.groupKey);
  return accountRail('sub2api', session.accountId, visible.map(account => {
    const status = readEffectiveStatus(account);
    const weekly = Number.isFinite(account.weeklyRemaining) ? formatPercent(account.weeklyRemaining / 100) : null;
    const stale = account.quotaStale || Date.now() - Date.parse(account.weeklyFetchedAt) > 600_000;
    const exp = formatSubscriptionExpiry(account.subscriptionExpiresAt);
    return {
      id: account.id, label: account.name, dot: status.dot,
      value: weekly ? `周余 ${weekly.text}${stale ? ' *' : ''}` : '—',
      color: weekly && !stale ? getBarColor(weekly.pct) : '',
      title: [account.email || account.name, exp ? `套餐${exp.text}` : ''].filter(Boolean).join(' · '),
      hint: weekly ? `主周额度余量 · ${formatRelativeTime(account.weeklyFetchedAt)}` : '主周额度等待采样',
      subtitle: exp?.shortText || account.platformDisplayName || status.text,
    };
  }));
}

function renderWindow(win, predictions) {
  const percent = Number.isFinite(win.usedPercent) ? 100 - win.usedPercent : null;
  const reset = formatResetTime(win.resetAt, percent, { timerState: win.timerState });
  const showDate = win.resetAt && !['pending', 'unknown'].includes(win.timerState);
  return quotaMeter({
    key: win.id, label: win.label || (win.isWeekly ? '每周额度' : '5 小时额度'),
    weekly: win.isWeekly, percent, timing: showDate ? time(win.resetAt, reset) : escapeHtml(reset),
    annotation: renderEtaHtml(predictions[win.id]),
  });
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

function wakeupButton(session, account, pool = null) {
  const data = session.data;
  if (!session.admin || !account || session.error || data?.error || !data?.supportsWakeup) return '';
  const pending = (pool?.windows ?? data.windows ?? []).some(w => w.timerState === 'pending');
  const waking = pendingWakeup(session);
  const suppressed = account.managedExternally || data.wakeupSuppressedReason === 'managed-by-local-agy';
  const target = pool ? `「${pool.name || pool.key}」池` : '此账号';
  return poolAction({
    action: 'sub2api-wakeup', value: pool?.key, highlight: pending,
    label: pending ? '激活计时' : '触发请求',
    title: suppressed ? `该账号已在本地 Antigravity 面板纳管，仍可手动向${target}发送轻量测试`
      : `向${target}发送轻量请求${pending ? '激活重置计时' : '验证可用性'}（不返回内容）`,
    busy: waking && (!pool || waking.poolKey === pool.key),
    disabled: waking || session.loading || session.saving,
  });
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

  const meters = windows => windows.map(win => renderWindow(win, data.quotaPredictions || {})).join('');
  if (data.quotaLayout === 'grouped' && hasGroups) {
    return quotaGrid(data.quotaGroups.map(group => quotaPool({
      name: group.name || group.key, summary: formatModelSummary(group), title: group.description,
      action: wakeupButton(session, account, group),
      body: meters(group.windows) + renderWakeupStatusHtml(data.wakeupByPool?.[group.key]),
    })));
  }
  return quotaGrid([quotaPool({
    name: account?.platformDisplayName || '账号额度', summary: planLabel(account, data),
    action: wakeupButton(session, account), body: meters(data.windows || []) + renderWakeupStatusHtml(data.wakeup),
  })]);
}

function header(session, account) {
  const status = readEffectiveStatus(account);
  const data = session.data;
  const badges = badge(account?.platformDisplayName) + badge(planLabel(account, data), 'info') +
    renderSubscriptionExpiryBadge(data?.subscriptionExpiresAt ?? account?.subscriptionExpiresAt) +
    (account ? badge(status.text, status.tone, { dot: status.dot }) : '');
  const who = [account?.name, account?.email].filter((v, i, a) => v && a.indexOf(v) === i).join(' · ');
  const meta = [data?.fetchedAt && formatRelativeTime(data.fetchedAt), '每 5 分钟同步',
    data?.stale && '显示上次读取的额度', status.staleRateLimit && '网关残留旧限流标记'].filter(Boolean);
  return { badges, subtitle: accountMeta(who, meta.join(' · ')) };
}

function renderAutoWeekly(session) {
  if (!session.admin || !session.data?.supportsWakeup) return '';
  const enabled = session.data?.wakeupConfig?.enabled ?? true;
  const busy = session.saving || pendingWakeup(session);
  const suppressedNote =
    session.data?.wakeupSuppressedReason === 'managed-by-local-agy'
      ? '<p class="agy-subtitle agy-subtitle-warn">检测到该邮箱已在本地 Antigravity 面板纳管，已自动跳过 Sub2API 侧的周刷新唤醒，避免重复触发。</p>'
      : '';
  return `<div class="agy-switch-row">
    <div><h3 class="agy-switch-title">周额度刷新后自动激活</h3>
      <p class="agy-switch-desc">两档额度都满且未计时时，延迟 2–15 分钟发送一次轻量请求。每个账号的每个池每周最多一次。</p>
      ${suppressedNote}
    </div>
    ${settingSwitch({ id: 'agy-sub2api-auto-weekly-toggle', action: 'sub2api-auto-weekly-toggle',
      label: 'Sub2API 周额度刷新自动激活开关', checked: enabled,
      pending: session.pendingWeekly, disabled: busy || session.loading })}
  </div>`;
}

function renderGlance(today) {
  const errors = today?.upstreamErrors ?? 0;
  return [
    ['今日请求', compactCount(today?.requests), count(today?.requests), errors > 0 ? `${count(errors)} 次上游错误` : ''],
    ['今日 Token', compactCount(today?.tokens), count(today?.tokens)],
    ['今日费用', cost(today?.standardCost), '按 Sub2API 网关标准价估算'],
  ];
}

function renderReset(session) {
  const { supportsReset, resetCredits: credits, resetPending, resetPendingReason, error, listError } =
    session.data || {};
  if (!supportsReset || !session.admin || (!(credits > 0) && !resetPending)) return '';
  const busy = session.saving || session.loading || pendingWakeup(session) || error || listError;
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
  const checkHint = session.data.adminUrl ? '请通过顶部控制台前往 Sub2API 核对。' : '请前往 Sub2API 核对。';
  const ackButtons = isAckable
    ? confirmAck
      ? `<button type="button" class="agy-btn agy-btn-primary" data-action="sub2api-reset-ack-confirm" ${busy ? 'disabled' : ''}>确认解除</button>
         <button type="button" class="agy-btn" data-action="sub2api-reset-ack-cancel" ${busy ? 'disabled' : ''}>取消</button>`
      : `<span class="agy-subtitle">${checkHint}</span><button type="button" class="agy-btn" data-action="sub2api-reset-ack-ask" ${busy ? 'disabled' : ''}>我已核对，解除暂停</button>`
    : '';
  return `<div class="agy-codex-settings" data-control="region:reset" data-selected="${confirm || confirmAck}">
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
  const busy = session.saving || session.loading || pendingWakeup(session) || session.data?.listError || !session.data;
  const canSchedule = session.admin && typeof account.schedulable === 'boolean';
  const activeBlocks =
    account.status === 'error'
      ? [
          [account.rateLimitUntil, '限流中'],
          [account.pausedUntil, '临时停调'],
          [account.overloadUntil, '过载中'],
        ].filter(([date]) => Date.parse(date) > Date.now())
      : [];
  const recoverLabel = status.staleRateLimit ? '清除旧限流标记' : '恢复账号状态';
  return `<div class="agy-codex-settings">
    <div><h3 class="agy-section-title">请求调度</h3>
      <p class="agy-subtitle">并发上限 ${count(account.concurrency)} · ${escapeHtml(status.text)}${
        status.date && !status.staleRateLimit ? ' · ' + cooldown(status.date) : ''
      }${status.staleRateLimit ? ' · 实时额度充足，但网关残留旧限流标记' : ''}</p>
      ${
        account.status === 'error'
          ? warning(account.errorMessage || '请在 Sub2API 查看具体错误。')
          : ''
      }
      ${activeBlocks.map(([date, label]) => `<p class="agy-subtitle">${label} · ${cooldown(date)}</p>`).join('')}
      ${session.admin ? '<p class="agy-subtitle">暂停后，Sub2API 将停止向此账号分配新请求。</p>' : ''}
      ${session.admin && recovery ? '<p class="agy-subtitle">恢复操作会清除网关记录的异常、限流、过载和临时停调状态。</p>' : ''}
    </div>
    ${
      session.admin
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
  const extra = detail && account ? `<div class="agy-kpi-grid">
    ${kpi('今日请求', compactCount(data?.today?.requests), `上游错误 ${count(data?.today?.upstreamErrors)}`, count(data?.today?.requests))}
    ${kpi('今日 Token', compactCount(data?.today?.tokens), '当前账号 · 经 Sub2API 网关', count(data?.today?.tokens))}
    ${kpi('今日费用', cost(data?.today?.standardCost), '按网关标准价估算')}
    ${renderPlatformFourthKpi(data)}
  </div>${renderReset(session)}${renderScheduling(session, account)}${renderAutoWeekly(session)}` : '';
  const hero = usagePanel('sub2api', {
    detail, ...header(session, account), busy: loading, disabled: session.saving || pendingWakeup(session),
    adminUrl: session.admin ? data?.adminUrl : null, version: session.admin ? session.gateway?.version : null,
    filters: renderGroupFilter(session), rail: renderAccounts(session),
    alerts: [data?.listError, error, data?.todayError, data?.modelsError].map(warning).join(''),
    quota: renderQuota(session, account), summary: renderGlance(data?.today), extra,
  });
  return detail && account
    ? hero + renderQuotaHistorySection(data) + renderHistorySection(session) + renderModelsSection(session)
    : hero;
}
