import { createGatewayVersion } from '../ui/gateway-version.js';
import { saveSelection } from '../ui/selection.js';
import { API_TIMEOUT_MS, apiRequest, getAuthToken, isBeszelAdmin } from '../api.js';
import {
  SUB2API_ACCOUNT_STORAGE_KEY,
  SUB2API_GROUP_STORAGE_KEY,
  SUB2API_POLL_MS,
  createSub2ApiSession,
  filterAccountsByGroup,
  pendingWakeup,
  resolveSub2ApiSelection,
  sub2apiUsagePath,
} from './store.js';

const RECOVERY_MESSAGES = new Map([
  ['error', '已清除账号异常'],
  ['rate-limit', '已解除限流'],
  ['temporary-pause', '已解除临时停调'],
  ['overload', '已清除过载状态'],
]);

/**
 * Encapsulates Sub2API gateway state and actions (group filter, account switch,
 * caching, scheduling, recovery, reset safety, wakeup, and auto-weekly toggle).
 */
export function createSub2ApiController({
  isSub2ApiDetailRoute,
  isOverviewRoute,
  render,
  showNotice,
  onUnauthorized,
}) {
  let session = null;
  let pendingRead = null;

  function syncToken(token) {
    if (token === (session?.token ?? null) && (!session || session.admin === isBeszelAdmin())) return false;
    clearSession();
    session = createSub2ApiSession(token);
    if (session?.admin) {
      session.gateway = createGatewayVersion({
        path: '/_agy/sub2api/version', signal: session.lifetime.signal,
        onUnauthorized: () => onUnauthorized(token),
        onChange: () => { if (isOverviewRoute() || isSub2ApiDetailRoute()) render(); },
      });
    }
    return true;
  }

  function getSession() {
    return session;
  }

  function clearSession() {
    pendingRead?.abort();
    pendingRead = null;
    session?.lifetime.abort();
    session = null;
  }

  async function fetchUsage({ force = false, showLoading = force } = {}) {
    const cur = session;
    const detail = isSub2ApiDetailRoute();
    if (!cur || (!detail && !isOverviewRoute())) return;
    void cur.gateway?.load();
    if (cur.loading || cur.saving || pendingWakeup(cur)) return;
    if (!force && (!detail || cur.lastFetchDetail) && Date.now() - cur.lastFetchMs < SUB2API_POLL_MS) {
      return;
    }
    const controller = new AbortController();
    pendingRead = controller;
    if (force) cur.cache.delete(cur.accountId);
    cur.lastFetchDetail = detail;
    cur.lastFetchMs = Date.now();
    cur.loading = true;
    if (showLoading) render();

    try {
      const path = sub2apiUsagePath({ accountId: cur.accountId, detail, force });
      const authToken = getAuthToken() || cur.token;
      const payload = await apiRequest(path, {
        method: force ? 'POST' : 'GET', signal: controller.signal,
        onUnauthorized: () => onUnauthorized(authToken),
      });
      if (cur !== session) return;

      if (
        cur.accountId !== payload.activeAccountId ||
        cur.resetExpectedCredits !== payload.resetCredits ||
        payload.resetPending ||
        payload.error
      ) {
        cur.resetExpectedCredits = null;
      }
      if (
        cur.accountId !== payload.activeAccountId ||
        !payload.resetPending ||
        !['unknown', 'balance-stale'].includes(payload.resetPendingReason)
      ) {
        cur.confirmResetAck = null;
      }

      // Cache only this account's fields, not a copy of every account per entry.
      const { accounts, groups, ...data } = payload;
      if (!Array.isArray(accounts)) throw new Error('Sub2API 账号快照不完整');
      cur.accounts = accounts;
      cur.groups = Array.isArray(groups) ? groups : [];
      const ids = new Set(accounts.map(a => a.id));
      for (const id of cur.cache.keys()) if (!ids.has(id)) cur.cache.delete(id);
      const groupValid = cur.groupKey === 'all' || cur.groups.some((g) => g.key === cur.groupKey);
      const visibleInGroup = groupValid ? filterAccountsByGroup(cur.accounts, cur.groupKey) : [];
      if (!groupValid || (visibleInGroup.length > 0 && !visibleInGroup.some((a) => a.id === payload.activeAccountId))) {
        cur.groupKey = 'all';
        saveSelection(SUB2API_GROUP_STORAGE_KEY, 'all');
      }

      cur.accountId = payload.activeAccountId;
      cur.data = data;
      cur.error = payload.error;
      if (cur.cache && payload.activeAccountId) {
        cur.cache.set(payload.activeAccountId, {
          data, weeklyFetchedAt: accounts.find(a => a.id === cur.accountId)?.weeklyFetchedAt,
          error: payload.error || null,
          fetchedMs: Date.now(),
          detail,
        });
      }
      if (force && payload.cooldownRemainingSec > 0) {
        showNotice(`刚刚已同步，请 ${payload.cooldownRemainingSec} 秒后再手动刷新`, 3000, 'info');
      }
    } catch (error) {
      if (!error.isAuthError) cur.error = error.message;
    } finally {
      if (pendingRead === controller) pendingRead = null;
      cur.loading = false;
      if (cur === session) {
        if (!detail && isSub2ApiDetailRoute()) await fetchUsage({ showLoading: true });
        else if (isOverviewRoute() || isSub2ApiDetailRoute()) render();
      }
    }
  }

  function selectAccount(accountId) {
    if (
      session?.saving ||
      !session?.accounts?.some((account) => account.id === accountId) ||
      session.accountId === accountId
    ) {
      return;
    }
    pendingRead?.abort();
    pendingRead = null;
    saveSelection(SUB2API_ACCOUNT_STORAGE_KEY, accountId);
    const { nextSession, shouldFetch, showLoading } = resolveSub2ApiSelection(session, accountId, {
      detail: isSub2ApiDetailRoute(),
    });
    session = nextSession;
    render();
    if (shouldFetch) fetchUsage({ showLoading });
  }

  function selectGroup(groupKey) {
    if (!session || session.saving) return;
    const nextGroup = groupKey || 'all';
    if (nextGroup === session.groupKey) return;
    session.groupKey = nextGroup;
    saveSelection(SUB2API_GROUP_STORAGE_KEY, nextGroup);
    const visible = filterAccountsByGroup(session.accounts, nextGroup);
    if (visible.length > 0 && !visible.some((a) => a.id === session.accountId)) {
      selectAccount(visible[0].id);
      return;
    }
    render();
  }

  async function performAction(operation, body, notice) {
    const cur = session;
    if (!cur) return;
    cur.saving = true;
    render();
    try {
      const authToken = getAuthToken() || cur.token;
      const payload = await apiRequest(`/_agy/sub2api/${operation}`, {
        method: 'POST', signal: cur.lifetime.signal,
        body,
        onUnauthorized: () => onUnauthorized(authToken),
        timeoutMs: API_TIMEOUT_MS.sub2apiWrite,
      });
      if (cur === session) {
        const { message, tone = 'success' } =
          typeof notice === 'function' ? notice(payload) : { message: notice };
        showNotice(message, tone === 'success' ? 3000 : 4500, tone);
      }
    } catch (error) {
      if (!error.isAuthError && cur === session) showNotice(error.message, 4500, 'error');
    } finally {
      cur.saving = false;
      cur.pendingWeekly = null;
      const changedQuota = operation !== 'wakeup/config';
      if (changedQuota) {
        cur.lastFetchMs = 0;
        cur.cache?.clear();
      }
      if (cur === session) {
        render();
        if (changedQuota) await fetchUsage({ showLoading: true });
      }
    }
  }

  function accountForWrite() {
    if (
      !isSub2ApiDetailRoute() ||
      !session?.admin ||
      session.loading ||
      session.saving ||
      pendingWakeup(session) ||
      session.data?.listError
    ) {
      return null;
    }
    return session?.accounts?.find(({ id }) => id === session.accountId) || null;
  }

  async function changeAccount(kind) {
    const account = accountForWrite();
    if (!account || (kind ? !RECOVERY_MESSAGES.has(kind) : typeof account.schedulable !== 'boolean')) {
      return;
    }
    if (kind) {
      await performAction('recovery', { accountId: account.id, kind }, RECOVERY_MESSAGES.get(kind));
      return;
    }
    const schedulable = !account.schedulable;
    await performAction(
      'scheduling',
      { accountId: account.id, schedulable },
      schedulable ? '已开启请求调度' : '已暂停接收新请求'
    );
  }

  async function resetQuota() {
    const account = accountForWrite();
    const { resetCredits, resetPending, error } = session?.data || {};
    const expectedCredits = session?.resetExpectedCredits;
    if (!account || resetPending || error || !(expectedCredits > 0) || expectedCredits !== resetCredits) {
      return;
    }
    session.resetExpectedCredits = null;
    await performAction('reset', { accountId: account.id, expectedCredits }, (payload) => {
      if (payload.outcome === 'pending') {
        return { message: '重置结果未知，已暂停此账号的重置，请在 Sub2API 核对', tone: 'info' };
      }
      const message =
        payload.windowsReset > 0 ? `已重置 ${payload.windowsReset} 个额度窗口` : '已消耗 1 次重置';
      const pending = [];
      if (!payload.cacheRefreshed) pending.push('额度缓存待同步');
      if (!payload.accountStateRecovered) pending.push('账号调度状态待确认');
      if (!pending.length && payload.hasWarning) pending.push('请核对 Sub2API 账号状态');
      return { message: [message, ...pending].join(' · '), tone: pending.length ? 'info' : 'success' };
    });
  }

  async function acknowledgeReset() {
    const account = accountForWrite();
    const { resetPending, resetPendingReason } = session?.data || {};
    if (!account || !resetPending || !['unknown', 'balance-stale'].includes(resetPendingReason)) return;
    session.confirmResetAck = null;
    await performAction('reset-ack', { accountId: account.id }, '已解除额度重置暂停状态');
  }

  async function wakeup(poolKey = null) {
    const origin = session;
    if (!origin?.admin || !origin.accountId || origin.loading || origin.saving || pendingWakeup(origin)) return;
    const { accountId, wakeups, lifetime } = origin;
    wakeups.set(accountId, { poolKey });
    render();

    let payload = null;
    let reqErr = null;
    try {
      const authToken = getAuthToken() || origin.token;
      payload = await apiRequest('/_agy/sub2api/wakeup', {
        method: 'POST', signal: lifetime.signal,
        body: { accountId, ...(poolKey ? { poolKey } : {}) },
        onUnauthorized: () => onUnauthorized(authToken),
        timeoutMs: API_TIMEOUT_MS.sub2apiWrite,
      });
    } catch (error) {
      reqErr = error;
    } finally {
      wakeups.delete(accountId);
      origin.cache.delete(accountId);
    }

    const cur = session;
    if (cur?.lifetime !== lifetime || cur.accountId !== accountId) return;
    cur.lastFetchMs = 0;
    if (reqErr) {
      if (!reqErr.isAuthError) showNotice(reqErr.message, 4500, 'error');
      else render();
      return;
    }

    if (cur.data && (payload?.wakeup || payload?.wakeupByPool)) {
      cur.data = {
        ...cur.data,
        ...(payload.wakeup ? { wakeup: payload.wakeup } : {}),
        ...(payload.wakeupByPool ? { wakeupByPool: payload.wakeupByPool } : {}),
        ...(payload.wakeupConfig ? { wakeupConfig: payload.wakeupConfig } : {}),
      };
    }
    if (payload?.cooldownRemainingSec > 0) {
      showNotice(`刚刚触发过请求，请 ${payload.cooldownRemainingSec} 秒后再试`, 3000, 'info');
    } else if (payload?.succeeded) {
      showNotice('Sub2API 请求成功，正在同步重置时间', 4000, 'success');
    } else {
      showNotice(`Sub2API 请求失败：${payload?.error || '请稍后重试'}`, 5000, 'error');
    }

    if (payload?.succeeded) {
      await fetchUsage({ force: true, showLoading: false });
    } else {
      render();
    }
  }

  async function toggleAutoWeekly() {
    if (!isSub2ApiDetailRoute() || !session?.admin || session.loading || session.saving || pendingWakeup(session)) {
      return;
    }
    const nextEnabled = !(session.data?.wakeupConfig?.enabled ?? true);
    const cur = session;
    cur.pendingWeekly = nextEnabled;
    await performAction('wakeup/config', { enabled: nextEnabled }, payload => {
      if (typeof payload.wakeupConfig?.enabled !== 'boolean') throw new Error('未能确认自动激活状态');
      // This config is gateway-wide, not an account quota mutation. Share
      // the confirmed value across cached selections without refetching.
      cur.data = { ...cur.data, wakeupConfig: payload.wakeupConfig };
      for (const entry of cur.cache.values()) {
        entry.data = { ...entry.data, wakeupConfig: payload.wakeupConfig };
      }
      cur.pendingWeekly = null;
      return { message: `已${payload.wakeupConfig.enabled ? '开启' : '关闭'} Sub2API 周额度自动激活` };
    });
  }

  function handleAction(action, value) {
    switch (action) {
      case 'refresh-sub2api':
        fetchUsage({ force: true });
        return true;
      case 'sub2api-wakeup':
        wakeup(value || null);
        return true;
      case 'sub2api-auto-weekly-toggle':
        toggleAutoWeekly();
        return true;
      case 'select-sub2api-group':
        selectGroup(value);
        return true;
      case 'select-sub2api-account':
        selectAccount(value);
        return true;
      case 'sub2api-scheduling':
        changeAccount();
        return true;
      case 'sub2api-recover':
        if (value) changeAccount(value);
        return true;
      case 'sub2api-reset-ask':
        if (session) session.resetExpectedCredits = session.data?.resetCredits ?? null;
        render();
        return true;
      case 'sub2api-reset-cancel':
        if (session) session.resetExpectedCredits = null;
        render();
        return true;
      case 'sub2api-reset-confirm':
        resetQuota();
        return true;
      case 'sub2api-reset-ack-ask':
        if (session) {
          session.confirmResetAck = session.accountId;
          render();
        }
        return true;
      case 'sub2api-reset-ack-cancel':
        if (session) {
          session.confirmResetAck = null;
          render();
        }
        return true;
      case 'sub2api-reset-ack-confirm':
        acknowledgeReset();
        return true;
      case 'sub2api-models':
        if (session) {
          session.modelsOpen = !session.modelsOpen;
          render();
        }
        return true;
      case 'sub2api-day':
        if (session) {
          session.selectedDay = value;
          render();
        }
        return true;
      case 'sub2api-metric':
        if (session) {
          session.metric = value;
          render();
        }
        return true;
      default:
        return false;
    }
  }

  return {
    syncToken,
    getSession,
    clearSession,
    fetchUsage,
    handleAction,
  };
}
