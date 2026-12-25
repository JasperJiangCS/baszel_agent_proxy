import { apiRequest, formatTtlText, getAuthToken } from './api.js';
import {
  getVisibleSwitcherProfiles,
  renderDetailHtml,
  renderModalHtml,
  renderOverviewHtml,
} from './views.js';
import { renderCodexHtml, codexUsagePath } from './codex.js';

const HOST_ID = 'agy-usage-host';
const MODAL_ID = 'agy-auth-modal';
const STYLE_ID = 'agy-usage-style';
const TOAST_ID = 'agy-toast';
const DETAIL_HASH = '#antigravity';
const CODEX_HASH = '#codex';
const AUTH_STORAGE_KEY = 'pocketbase_auth';
const SELECTED_PROFILE_STORAGE_KEY = 'agy_selected_profile_id';
const CODEX_ACCOUNT_STORAGE_KEY = 'agy_selected_codex_account';
const POLL_MS = 60_000;
const TICK_MS = 30_000;
const CODEX_RECOVERY_MESSAGES = new Map([
  ['error', '已清除账号异常'],
  ['rate-limit', '已解除限流'],
  ['temporary-pause', '已解除临时停调'],
  ['overload', '已清除过载状态'],
]);

function loadSavedProfileId() {
  try {
    const val = localStorage.getItem(SELECTED_PROFILE_STORAGE_KEY);
    return typeof val === 'string' && val.trim() ? val.trim() : 'primary';
  } catch {
    return 'primary';
  }
}

function saveSelectedProfileId(id) {
  try {
    localStorage.setItem(SELECTED_PROFILE_STORAGE_KEY, id);
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

const state = {
  profiles: [],
  maxProfiles: 20,
  selectedProfileId: loadSavedProfileId(),
  currentData: null,
  detailsData: null,
  isLoading: true,
  isDetailsLoading: false,
  refreshingProfileIds: new Set(),
  wakingPoolKeys: new Set(),
  wakeupConfig: { enabled: true, pools: ['gemini'] },
  isSavingWakeupConfig: false,
  isSavingSettings: false,
  isCompacting: false,
  compactResult: null,
  addingProfile: false,
  renamingProfileId: null,
  confirmDeleteProfileId: null,
  promotingProfileId: null,
  isMutatingProfile: false,
  noticeText: '',
  noticeTimer: null,
  pollTimer: null,
  tickTimer: null,
  lastFetchMs: 0,
  lastDetailsFetchMs: 0,
  chartWindow: '5h',
  chartRange: '24h',
  modelsExpanded: true,
  modelFilter: 'all',
  conversationsExpanded: false,
  expandedModelIds: new Set(),
  modal: {
    open: false,
    mode: 'relogin',
    creating: false,
    newProfileLabel: '',
    profileId: 'primary',
    profileLabel: '主账号',
    isPrimary: true,
    currentEmail: null,
    phase: 'loading',
    sessionId: null,
    authUrl: null,
    expiresAt: null,
    submitting: false,
    sessionClosed: false,
    error: '',
    copied: false,
    newEmail: null,
    ttlTimer: null,
    copiedTimer: null,
  },
};

let syncQueued = false;
let savedBodyOverflow = null;
let usageReqSeq = 0;
let detailsReqSeq = 0;
let codexSession = null;

function getProfileById(profileId) {
  return state.profiles.find((p) => p && p.id === profileId) || null;
}

function resetProfileViewState() {
  state.detailsData = null;
  state.expandedModelIds.clear();
  state.compactResult = null;
  state.lastDetailsFetchMs = 0;
}

function setSelectedProfileId(profileId) {
  if (!profileId) return;
  if (profileId !== state.selectedProfileId) {
    state.selectedProfileId = profileId;
    saveSelectedProfileId(profileId);
  }
  resetProfileViewState();
}

function resolveCanonicalProfileId(profileId) {
  const visible = getVisibleSwitcherProfiles(state.profiles);
  const fallbackId = visible[0]?.id || state.profiles[0]?.id || 'primary';
  const target = getProfileById(profileId);
  if (!target) return fallbackId;
  if (!target.isPrimary && target.sharedWithProfileId) {
    const canonical = getProfileById(target.sharedWithProfileId);
    return canonical && (!canonical.sharedWithProfileId || canonical.isPrimary)
      ? canonical.id
      : fallbackId;
  }
  return target.id;
}

function getSelectedProfileData() {
  if (!state.profiles.length) return state.currentData;
  const resolvedId = resolveCanonicalProfileId(state.selectedProfileId);
  const found = getProfileById(resolvedId);
  if (found) {
    if (resolvedId !== state.selectedProfileId) {
      state.selectedProfileId = resolvedId;
      saveSelectedProfileId(resolvedId);
    }
    return found;
  }
  return state.currentData;
}

function makeUnauthorizedHandler() {
  const authToken = getAuthToken();
  return () => handleUnauthorized(authToken);
}

function syncProfilesFromResponse(payload) {
  if (Number.isFinite(payload?.maxProfiles) && payload.maxProfiles > 0) {
    state.maxProfiles = payload.maxProfiles;
  }
  if (payload?.wakeupConfig && typeof payload.wakeupConfig === 'object') {
    state.wakeupConfig = {
      enabled: Boolean(payload.wakeupConfig.enabled),
      pools: Array.isArray(payload.wakeupConfig.pools) ? [...payload.wakeupConfig.pools] : ['gemini'],
    };
  }
  if (!Array.isArray(payload?.profiles) || payload.profiles.length === 0) {
    return { redirected: false, targetLabel: null };
  }

  state.profiles = payload.profiles;
  const resolvedId = resolveCanonicalProfileId(state.selectedProfileId);
  const redirected = resolvedId !== state.selectedProfileId;
  if (redirected) {
    setSelectedProfileId(resolvedId);
  }
  state.currentData = getSelectedProfileData();
  return { redirected, targetLabel: state.currentData?.label || null };
}

function isHomePathname() {
  const p = window.location.pathname || '/';
  return p === '/' || p === '';
}

function isDetailRoute() {
  return isHomePathname() && window.location.hash === DETAIL_HASH;
}

function isCodexDetailRoute() {
  return isHomePathname() && window.location.hash === CODEX_HASH;
}

function isOverviewRoute() {
  return isHomePathname() && !isDetailRoute() && !isCodexDetailRoute();
}

function findBeszelMain(wrapper, host) {
  if (!wrapper) return null;
  try {
    const direct = wrapper.querySelector(':scope > .container.relative');
    if (direct && direct !== host) return direct;
  } catch {
    // Fallback for lightweight selectors that do not support :scope.
  }
  return (
    Array.from(wrapper.children || []).find(
      (el) => el !== host && el.classList?.contains?.('container') && el.classList?.contains?.('relative')
    ) || null
  );
}

function ensureStylesheetLink() {
  if (document.getElementById(STYLE_ID) || document.querySelector?.('link[href="/_agy/styles.css"]')) {
    return;
  }
  const link = document.createElement('link');
  link.id = STYLE_ID;
  link.rel = 'stylesheet';
  link.href = '/_agy/styles.css';
  document.head.appendChild(link);
}

function removeToastElement() {
  document.getElementById(TOAST_ID)?.remove();
}

function renderToastElement(msg, tone = 'info') {
  if (!msg) {
    removeToastElement();
    return;
  }
  ensureStylesheetLink();
  let toast = document.getElementById(TOAST_ID);
  if (!toast) {
    toast = document.createElement('div');
    toast.id = TOAST_ID;
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    document.body.appendChild(toast);
  }
  toast.className = `agy-toast is-${tone}`;
  toast.textContent = msg;
}

function handleUnauthorized(rejectedToken) {
  if (rejectedToken) {
    const token = getAuthToken();
    if (token && token !== rejectedToken) {
      syncMount();
      return;
    }
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
      // PocketBase listens for storage events, which the browser only sends to other tabs.
      window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY }));
    } catch {
      // The expired token is ignored by getAuthToken even when storage is unavailable.
    }
  }
  usageReqSeq++;
  detailsReqSeq++;
  state.profiles = [];
  state.currentData = null;
  state.detailsData = null;
  state.refreshingProfileIds.clear();
  state.wakingPoolKeys.clear();
  state.promotingProfileId = null;
  state.noticeText = '';
  if (state.noticeTimer) {
    clearTimeout(state.noticeTimer);
    state.noticeTimer = null;
  }
  removeToastElement();
  removeModalElement();
  syncMount();
}

function showNotice(msg, durationMs = 4000, tone = 'info') {
  state.noticeText = msg;
  if (state.noticeTimer) clearTimeout(state.noticeTimer);
  render();
  renderToastElement(msg, tone);
  state.noticeTimer = setTimeout(() => {
    state.noticeText = '';
    state.noticeTimer = null;
    removeToastElement();
    render();
  }, durationMs);
}

let lastRenderedAgyProfileId = null;

export function renderHostWithPreservedScroll(
  host,
  { detailMode = false, codexDetail = false, html = '', selectedProfileId = 'primary', activeElement = null } = {}
) {
  if (!host) return;
  const prevAgySwitcher = host.querySelector?.('[aria-label="切换账号 Profile"]') || null;
  const agyScrollLeft = prevAgySwitcher?.scrollLeft || 0;
  const prevCodexSwitcher = host.querySelector?.('[aria-label="切换 Codex 账号"]') || null;
  const codexScrollLeft = prevCodexSwitcher?.scrollLeft || 0;

  const focusedAction = activeElement && host.contains?.(activeElement) ? activeElement.dataset?.action : null;
  const focusedValue = focusedAction ? activeElement.dataset?.value : null;
  const preserveFocus = Boolean(
    focusedAction === 'select-profile' ||
      (focusedAction &&
        activeElement.closest?.(
          'section[aria-label^="Codex"], .agy-codex-history, .agy-codex-model-table, [aria-label="网关历史用量"], [aria-label="模型用量与配置"]'
        ))
  );

  host.className = detailMode
    ? 'container agy-mode-detail'
    : codexDetail
      ? 'container agy-mode-detail agy-stack'
      : 'container agy-mode-overview agy-stack';
  host.innerHTML = html;

  const nextAgySwitcher = host.querySelector?.('[aria-label="切换账号 Profile"]') || null;
  if (nextAgySwitcher) {
    if (agyScrollLeft) nextAgySwitcher.scrollLeft = agyScrollLeft;
    if (!prevAgySwitcher || lastRenderedAgyProfileId !== selectedProfileId) {
      nextAgySwitcher
        .querySelector?.('.agy-profile-tab.is-active')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
    lastRenderedAgyProfileId = selectedProfileId;
  } else {
    lastRenderedAgyProfileId = null;
  }

  if (codexScrollLeft) {
    const nextCodexSwitcher = host.querySelector?.('[aria-label="切换 Codex 账号"]') || null;
    if (nextCodexSwitcher) nextCodexSwitcher.scrollLeft = codexScrollLeft;
  }

  if (preserveFocus && focusedAction) {
    Array.from(host.querySelectorAll?.('[data-action]') || [])
      .find((el) => el.dataset?.action === focusedAction && el.dataset?.value === focusedValue)
      ?.focus?.({ preventScroll: true });
  }
}

function render() {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  const detailMode = isDetailRoute();
  const codexDetail = !detailMode && isCodexDetailRoute();
  const codexHtml = !detailMode && codexSession ? renderCodexHtml(codexSession, { detail: codexDetail }) : '';
  const html = detailMode
    ? renderDetailHtml(state)
    : codexDetail
      ? codexHtml
      : renderOverviewHtml(state) + codexHtml;

  renderHostWithPreservedScroll(host, {
    detailMode,
    codexDetail,
    html,
    selectedProfileId: state.selectedProfileId || 'primary',
    activeElement: document.activeElement,
  });
}

async function fetchCodexUsage({ force = false, showLoading = force } = {}) {
  const session = codexSession;
  const detail = isCodexDetailRoute();
  if (!session || session.loading || session.saving || (!detail && !isOverviewRoute())) return;
  if (!force && (!detail || session.lastFetchDetail) && Date.now() - session.lastFetchMs < POLL_MS) return;
  session.lastFetchDetail = detail;
  session.lastFetchMs = Date.now();
  session.loading = true;
  if (showLoading) render();

  try {
    const path = codexUsagePath({ accountId: session.accountId, detail, force });
    const authToken = getAuthToken() || session.token;
    const payload = await apiRequest(path, {
      method: force ? 'POST' : 'GET',
      onUnauthorized: () => handleUnauthorized(authToken),
    });
    if (session !== codexSession) return;
    if (session.accountId !== payload.activeAccountId || session.resetExpectedCredits !== payload.resetCredits ||
        payload.resetPending || payload.error) session.resetExpectedCredits = null;
    if (session.accountId !== payload.activeAccountId || !payload.resetPending ||
        payload.resetPendingReason !== 'unknown') session.confirmResetAck = null;
    session.accounts = payload.accounts;
    session.accountId = payload.activeAccountId;
    session.data = payload;
    session.error = payload.error;
    if (session.cache && payload.activeAccountId) {
      session.cache.set(payload.activeAccountId, {
        data: payload,
        error: payload.error || null,
        fetchedMs: Date.now(),
        detail,
      });
    }
    if (force && payload.cooldownRemainingSec > 0) {
      showNotice(`刚刚已同步，请 ${payload.cooldownRemainingSec} 秒后再手动刷新`, 3000);
    }
  } catch (error) {
    if (!error.isAuthError) session.error = error.message;
  } finally {
    session.loading = false;
    if (session === codexSession) {
      if (!detail && isCodexDetailRoute()) await fetchCodexUsage({ showLoading: true });
      else if (isOverviewRoute() || isCodexDetailRoute()) render();
    }
  }
}

export function resolveCodexSelection(session, accountId, { detail = false, now = Date.now(), maxAgeMs = POLL_MS } = {}) {
  const cached = session?.cache?.get(accountId) || null;
  const cacheUsable = Boolean(cached && (!detail || cached.detail));
  const fresh = Boolean(cacheUsable && now - cached.fetchedMs < maxAgeMs);
  return {
    nextSession: {
      ...session,
      accountId,
      data: cacheUsable ? cached.data : null,
      error: cacheUsable ? cached.error : null,
      loading: false,
      lastFetchMs: fresh ? cached.fetchedMs : 0,
      lastFetchDetail: cacheUsable ? cached.detail : false,
      selectedDay: null,
      modelsOpen: false,
      resetExpectedCredits: null,
      confirmResetAck: null,
    },
    shouldFetch: !fresh,
    showLoading: !cacheUsable,
  };
}

function selectCodexAccount(accountId) {
  const session = codexSession;
  if (session?.saving || !session?.accounts?.some((account) => account.id === accountId) || session.accountId === accountId) return;
  try {
    localStorage.setItem(CODEX_ACCOUNT_STORAGE_KEY, accountId);
  } catch {
    // Storage can be unavailable in private browsing.
  }
  const { nextSession, shouldFetch, showLoading } = resolveCodexSelection(session, accountId, {
    detail: isCodexDetailRoute(),
  });
  codexSession = nextSession;
  render();
  if (shouldFetch) {
    fetchCodexUsage({ showLoading });
  }
}

async function performCodexAccountAction(operation, body, notice) {
  const session = codexSession;
  session.saving = true;
  render();
  try {
    const authToken = getAuthToken() || session.token;
    const payload = await apiRequest(`/_agy/codex/${operation}`, {
      method: 'POST', body, onUnauthorized: () => handleUnauthorized(authToken),
    });
    if (session === codexSession) {
      const { message, tone = 'success' } = typeof notice === 'function' ? notice(payload) : { message: notice };
      showNotice(message, tone === 'success' ? 3000 : 4500, tone);
    }
  } catch (error) {
    if (!error.isAuthError && session === codexSession) showNotice(error.message, 4500, 'error');
  } finally {
    session.saving = false;
    session.lastFetchMs = 0;
    session.cache?.clear();
    if (session === codexSession) {
      render();
      await fetchCodexUsage({ showLoading: true });
    }
  }
}

function codexAccountForWrite() {
  const session = codexSession;
  if (!isCodexDetailRoute() || !session?.admin || session.loading || session.saving || session.data?.listError) return null;
  return session?.accounts?.find(({ id }) => id === session.accountId) || null;
}

async function changeCodexAccount(kind) {
  const account = codexAccountForWrite();
  if (!account || (kind ? !CODEX_RECOVERY_MESSAGES.has(kind) : typeof account.schedulable !== 'boolean')) return;
  if (kind) {
    await performCodexAccountAction('recovery', { accountId: account.id, kind }, CODEX_RECOVERY_MESSAGES.get(kind));
    return;
  }
  const schedulable = !account.schedulable;
  await performCodexAccountAction('scheduling', { accountId: account.id, schedulable },
    schedulable ? '已开启请求调度' : '已暂停接收新请求');
}

async function resetCodexQuota() {
  const account = codexAccountForWrite();
  const { resetCredits, resetPending, error } = codexSession?.data || {};
  const expectedCredits = codexSession?.resetExpectedCredits;
  if (!account || resetPending || error || !(expectedCredits > 0) || expectedCredits !== resetCredits) return;
  codexSession.resetExpectedCredits = null;
  await performCodexAccountAction('reset', { accountId: account.id, expectedCredits }, (payload) => {
    if (payload.outcome === 'pending') {
      return { message: '重置结果未知，已暂停此账号的重置，请在 Sub2API 核对', tone: 'info' };
    }
    const message = payload.windowsReset > 0 ? `已重置 ${payload.windowsReset} 个额度窗口` : '已消耗 1 次重置';
    const pending = [];
    if (!payload.cacheRefreshed) pending.push('额度缓存待同步');
    if (!payload.accountStateRecovered) pending.push('账号调度状态待确认');
    if (!pending.length && payload.hasWarning) pending.push('请核对 Sub2API 账号状态');
    return { message: [message, ...pending].join(' · '), tone: pending.length ? 'info' : 'success' };
  });
}

async function acknowledgeCodexResetAction() {
  const account = codexAccountForWrite();
  const { resetPending, resetPendingReason } = codexSession?.data || {};
  if (!account || !resetPending || resetPendingReason !== 'unknown') return;
  codexSession.confirmResetAck = null;
  await performCodexAccountAction('reset-ack', { accountId: account.id }, '已解除额度重置暂停状态');
}

async function handleCodexWakeup() {
  const session = codexSession;
  if (!session?.admin || !session.accountId || session.loading || session.saving || session.waking) return;
  session.waking = true;
  render();

  let payload = null;
  let reqErr = null;
  try {
    const authToken = getAuthToken() || session.token;
    payload = await apiRequest('/_agy/codex/wakeup', {
      method: 'POST',
      body: { accountId: session.accountId },
      onUnauthorized: () => handleUnauthorized(authToken),
    });
  } catch (error) {
    reqErr = error;
  } finally {
    if (session === codexSession) session.waking = false;
  }

  if (session !== codexSession) return;
  if (reqErr) {
    if (!reqErr.isAuthError) showNotice(reqErr.message, 4500, 'error');
    else render();
    return;
  }

  if (session.data && payload?.wakeup) {
    session.data = {
      ...session.data,
      wakeup: payload.wakeup,
      ...(payload.wakeupConfig ? { wakeupConfig: payload.wakeupConfig } : {}),
    };
  }
  if (payload?.cooldownRemainingSec > 0) {
    showNotice(`刚刚触发过 Codex 请求，请 ${payload.cooldownRemainingSec} 秒后再试`, 3000, 'info');
  } else if (payload?.succeeded) {
    showNotice('Codex 请求成功，正在同步重置时间', 4000, 'success');
  } else {
    showNotice(`Codex 请求失败：${payload?.error || '请稍后重试'}`, 5000, 'error');
  }

  if (payload?.succeeded) {
    session.lastFetchMs = 0;
    session.cache?.delete(session.accountId);
    await fetchCodexUsage({ force: true, showLoading: false });
  } else {
    render();
  }
}

async function toggleCodexAutoWeekly() {
  const session = codexSession;
  if (!isCodexDetailRoute() || !session?.admin || session.loading || session.saving || session.waking) return;
  const nextEnabled = !(session.data?.wakeupConfig?.enabled ?? true);
  await performCodexAccountAction(
    'wakeup/config',
    { enabled: nextEnabled },
    nextEnabled ? '已开启 Codex 周额度自动激活' : '已关闭 Codex 周额度自动激活'
  );
}

function openCodexDetail() {
  if (!getAuthToken() || isCodexDetailRoute()) return;
  history.pushState({ agyView: 'codex' }, '', `/${CODEX_HASH}`);
  syncMount();
  window.scrollTo?.(0, 0);
}

function closeCodexDetail() {
  if (history.state?.agyView === 'codex') {
    history.back();
    return;
  }
  history.replaceState(null, '', '/');
  syncMount();
  window.scrollTo?.(0, 0);
}

function openDetailView() {
  if (!getAuthToken()) return;
  if (!isDetailRoute()) {
    history.pushState({ agyView: 'detail' }, '', `/${DETAIL_HASH}`);
  }
  syncMount();
  window.scrollTo?.(0, 0);
  fetchDetails();
}

function closeDetailView() {
  if (isDetailRoute()) {
    if (window.history?.state?.agyView === 'detail' && typeof window.history.back === 'function') {
      window.history.back();
      setTimeout(() => {
        if (isDetailRoute()) {
          history.replaceState(null, '', '/');
          syncMount();
        }
      }, 50);
      return;
    }
    history.replaceState(null, '', '/');
  }
  syncMount();
  window.scrollTo?.(0, 0);
}

async function fetchUsage({ silent = false } = {}) {
  if (!getAuthToken()) return;
  const reqProfileId = state.selectedProfileId || 'primary';
  const seq = ++usageReqSeq;
  if (!silent && !state.currentData) {
    state.isLoading = true;
    render();
  }
  try {
    const data = await apiRequest(`/_agy/usage?profile=${encodeURIComponent(reqProfileId)}`, {
      onUnauthorized: makeUnauthorizedHandler(),
    });
    if (seq !== usageReqSeq) return;
    const syncRes = syncProfilesFromResponse(data);
    if (!state.profiles.length || state.selectedProfileId === reqProfileId || syncRes.redirected) {
      state.currentData = getSelectedProfileData() || data;
    }
    state.isLoading = false;
    state.lastFetchMs = Date.now();
    render();
  } catch (err) {
    if (seq !== usageReqSeq) return;
    // Fallback to primary if saved selectedProfileId no longer exists on server.
    if (reqProfileId !== 'primary' && /未找到 Profile|404/i.test(String(err?.message || ''))) {
      state.selectedProfileId = 'primary';
      saveSelectedProfileId('primary');
      return fetchUsage({ silent });
    }
    state.isLoading = false;
    if (err?.isAuthError) return;
    if (!state.currentData) {
      state.currentData = { groups: [], availableModels: [], lastError: String(err?.message || err) };
    }
    render();
  }
}

async function fetchDetails({ silent = false, fresh = false } = {}) {
  if (!getAuthToken()) return;
  const reqProfileId = state.selectedProfileId || 'primary';
  const seq = ++detailsReqSeq;
  if (!silent) {
    state.isDetailsLoading = true;
    render();
  }
  try {
    const url = `/_agy/details?profile=${encodeURIComponent(reqProfileId)}${fresh ? '&fresh=1' : ''}`;
    const payload = await apiRequest(url, { onUnauthorized: makeUnauthorizedHandler() });
    if (seq !== detailsReqSeq) return;
    const syncRes = syncProfilesFromResponse(payload);
    if (syncRes.redirected && state.selectedProfileId !== reqProfileId) {
      return fetchDetails({ silent, fresh });
    }

    if (reqProfileId !== state.selectedProfileId) {
      return;
    }
    state.detailsData = payload;
    if (payload?.usage) state.currentData = getSelectedProfileData() || payload.usage;
    state.isLoading = false;
    state.isDetailsLoading = false;
    state.lastFetchMs = Date.now();
    state.lastDetailsFetchMs = Date.now();
    render();
  } catch (err) {
    if (seq !== detailsReqSeq) return;
    if (reqProfileId !== 'primary' && /未找到 Profile|404/i.test(String(err?.message || ''))) {
      state.selectedProfileId = 'primary';
      saveSelectedProfileId('primary');
      return fetchDetails({ silent, fresh });
    }
    if (reqProfileId !== state.selectedProfileId) return;
    state.isDetailsLoading = false;
    state.isLoading = false;
    if (err?.isAuthError) return;
    if (!silent) showNotice(`加载详情失败：${err?.message || err}`, 4000, 'error');
    else render();
  }
}

function selectProfile(profileId) {
  if (!profileId || profileId === state.selectedProfileId) return;
  const target = getProfileById(profileId);
  if (!target) return;

  setSelectedProfileId(profileId);
  state.currentData = target;

  if (isDetailRoute()) {
    fetchDetails({ silent: false });
  } else {
    render();
    if (!target.agentSummary || Date.now() - state.lastFetchMs > 30_000) {
      fetchUsage({ silent: true });
    }
  }
}

async function handleManualRefresh() {
  const reqProfileId = state.selectedProfileId || 'primary';
  if (state.refreshingProfileIds.has(reqProfileId) || !getAuthToken()) return;
  state.refreshingProfileIds.add(reqProfileId);
  usageReqSeq++;
  detailsReqSeq++;
  render();

  let refreshErr = null;
  let data = null;
  try {
    data = await apiRequest('/_agy/refresh', {
      method: 'POST',
      body: { profileId: reqProfileId },
      onUnauthorized: makeUnauthorizedHandler(),
    });
  } catch (err) {
    refreshErr = err;
  } finally {
    state.refreshingProfileIds.delete(reqProfileId);
  }

  if (refreshErr) {
    if (!refreshErr?.isAuthError) {
      showNotice(`刷新失败：${refreshErr?.message || refreshErr}`, 4000, 'error');
    } else {
      render();
    }
    return;
  }

  const { redirected, targetLabel } = syncProfilesFromResponse(data);
  if (reqProfileId === state.selectedProfileId) {
    state.currentData = getSelectedProfileData() || data;
    if (state.detailsData) state.detailsData = { ...state.detailsData, usage: state.currentData };
  }
  state.isLoading = false;
  state.lastFetchMs = Date.now();

  if (
    isDetailRoute() &&
    !(data.cooldownRemainingSec > 0) &&
    (reqProfileId === state.selectedProfileId || redirected)
  ) {
    await fetchDetails({ silent: true, fresh: true });
  }
  const refreshed = redirected
    ? getSelectedProfileData()
    : getProfileById(reqProfileId) || data;
  if (data.cooldownRemainingSec > 0) {
    showNotice(`刚刚已同步，请 ${data.cooldownRemainingSec} 秒后再手动刷新`, 3000, 'info');
  } else if (refreshed?.status === 'error' || (refreshed?.status === 'stale' && refreshed?.lastError)) {
    showNotice(`刷新失败：${refreshed.lastError || '采集异常'}`, 5000, 'error');
  } else if (refreshed?.status === 'ineligible') {
    showNotice(`账号受限：${refreshed.lastError || '暂不符合 Antigravity 使用资格'}`, 5000, 'error');
  } else if (refreshed?.status === 'unauthenticated' && refreshed?.errorKind === 'expired') {
    showNotice(refreshed.lastError || '登录凭证已过期，请重新授权', 5000, 'error');
  } else if (refreshed?.status === 'unauthenticated') {
    showNotice('该 Profile 尚未登录 Google 账号', 3500, 'info');
  } else if (redirected) {
    showNotice(`该账号已与「${targetLabel || '主账号'}」同步，已自动切换查看`, 3500, 'info');
  } else if (data.coalesced) {
    showNotice('已同步最新数据（复用进行中的刷新）', 2500, 'success');
  } else {
    render();
  }
}

async function updateSettingsPatch(patch) {
  if (state.isSavingSettings || !getAuthToken()) return;
  const reqProfileId = state.selectedProfileId || 'primary';
  state.isSavingSettings = true;
  render();

  try {
    const data = await apiRequest('/_agy/settings', {
      method: 'POST',
      body: { ...patch, profileId: reqProfileId },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    syncProfilesFromResponse(data);
    if (reqProfileId === state.selectedProfileId) {
      if (state.currentData) {
        state.currentData = {
          ...state.currentData,
          activeModel: data.activeModel,
          useG1Credits: data.useG1Credits,
        };
      }
      if (state.detailsData?.usage) {
        state.detailsData = {
          ...state.detailsData,
          usage: {
            ...state.detailsData.usage,
            activeModel: data.activeModel,
            useG1Credits: data.useG1Credits,
          },
        };
      }
    }
    state.isSavingSettings = false;
    showNotice(
      patch.model !== undefined
        ? `默认模型已切换为 ${data.activeModel}（新开会话生效）`
        : `AI Credits 超额兜底已${data.useG1Credits ? '开启' : '关闭'}`,
      4000,
      'success'
    );
  } catch (err) {
    state.isSavingSettings = false;
    if (!err?.isAuthError) showNotice(`保存设置失败：${err?.message || err}`, 4500, 'error');
    else render();
  }
}

async function handleWakeupPool(pool) {
  if (!pool || !getAuthToken()) return;
  const reqProfileId = state.selectedProfileId || 'primary';
  const wakeKey = `${reqProfileId}:${pool}`;
  if (state.wakingPoolKeys.has(wakeKey)) return;

  state.wakingPoolKeys.add(wakeKey);
  usageReqSeq++;
  detailsReqSeq++;
  render();

  let reqErr = null;
  let data = null;
  try {
    data = await apiRequest('/_agy/wakeup', {
      method: 'POST',
      body: { profileId: reqProfileId, pool },
      onUnauthorized: makeUnauthorizedHandler(),
    });
  } catch (err) {
    reqErr = err;
  } finally {
    state.wakingPoolKeys.delete(wakeKey);
  }

  if (reqErr) {
    if (!reqErr?.isAuthError) {
      showNotice(`触发请求失败：${reqErr?.message || reqErr}`, 4500, 'error');
    } else {
      render();
    }
    return;
  }

  const { redirected } = syncProfilesFromResponse(data);
  if (data?.usage && (reqProfileId === state.selectedProfileId || redirected)) {
    state.currentData = getSelectedProfileData() || data.usage;
    if (state.detailsData) state.detailsData = { ...state.detailsData, usage: state.currentData };
  }
  state.isLoading = false;
  state.lastFetchMs = Date.now();

  if (isDetailRoute() && data?.succeeded && (reqProfileId === state.selectedProfileId || redirected)) {
    await fetchDetails({ silent: true, fresh: true });
  }

  const label =
    getProfileById(state.selectedProfileId)?.label ||
    getProfileById(reqProfileId)?.label ||
    '当前账号';
  const poolName = pool === '3p' ? 'Claude & GPT' : 'Gemini';

  if (data?.cooldownRemainingSec > 0) {
    showNotice(`刚刚触发过 ${poolName}，请 ${data.cooldownRemainingSec} 秒后再试`, 3000, 'info');
  } else if (data?.succeeded) {
    showNotice(`「${label}」${poolName} 请求成功，已同步重置时间`, 4000, 'success');
  } else {
    showNotice(
      `「${label}」${poolName} 请求失败：${data?.error || '请稍后重试'}`,
      5000,
      'error'
    );
  }
}

async function updateWakeupConfigPatch(patch) {
  if (state.isSavingWakeupConfig || !getAuthToken()) return;
  state.isSavingWakeupConfig = true;
  render();

  try {
    const data = await apiRequest('/_agy/wakeup/config', {
      method: 'POST',
      body: patch,
      onUnauthorized: makeUnauthorizedHandler(),
    });
    if (data?.wakeupConfig) {
      state.wakeupConfig = {
        enabled: Boolean(data.wakeupConfig.enabled),
        pools: Array.isArray(data.wakeupConfig.pools) ? [...data.wakeupConfig.pools] : ['gemini'],
      };
    }
    state.isSavingWakeupConfig = false;
    const msg =
      patch.enabled !== undefined
        ? `周额度自动激活已${state.wakeupConfig.enabled ? '开启' : '关闭'}`
        : `自动激活范围已更新为${
            state.wakeupConfig.pools.includes('3p') ? '全部模型池' : '仅 Gemini'
          }`;
    showNotice(msg, 3500, 'success');
  } catch (err) {
    state.isSavingWakeupConfig = false;
    if (!err?.isAuthError) showNotice(`保存自动激活设置失败：${err?.message || err}`, 4500, 'error');
    else render();
  }
}

async function handleCompact(dryRun) {
  if (state.isCompacting || !getAuthToken()) return;
  const reqProfileId = state.selectedProfileId || 'primary';
  state.isCompacting = true;
  render();

  try {
    const data = await apiRequest('/_agy/conversations/compact', {
      method: 'POST',
      body: { profileId: reqProfileId, dryRun: Boolean(dryRun) },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    if (reqProfileId !== state.selectedProfileId) {
      state.isCompacting = false;
      return;
    }
    state.compactResult = {
      dryRun: Boolean(data.dryRun),
      output: data.output || '',
      beforeBytes: data.beforeBytes || 0,
      afterBytes: data.afterBytes || 0,
      savedBytes: data.savedBytes || 0,
    };
    if (data.agents) {
      if (state.detailsData) state.detailsData = { ...state.detailsData, agents: data.agents };
      if (state.currentData && data.agents.summary) {
        state.currentData = { ...state.currentData, agentSummary: data.agents.summary };
      }
    }
    state.isCompacting = false;
    render();
  } catch (err) {
    state.isCompacting = false;
    if (err?.isAuthError) return;
    if (reqProfileId === state.selectedProfileId) {
      state.compactResult = { dryRun: Boolean(dryRun), error: err?.message || String(err) };
    }
    render();
  }
}

function isProfileBusy() {
  return Boolean(state.isMutatingProfile || state.promotingProfileId);
}

/* Profile Management Actions */
async function handleAddProfile() {
  if (isProfileBusy() || !getAuthToken()) return;
  const input = document.getElementById('agy-add-profile-input');
  const label = String(input?.value || '').trim();
  if (!label) {
    showNotice('请输入新 Profile 名称', 3000, 'error');
    return;
  }

  state.isMutatingProfile = true;
  render();

  try {
    const data = await apiRequest('/_agy/profiles', {
      method: 'POST',
      body: { label },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    state.isMutatingProfile = false;
    state.addingProfile = false;
    syncProfilesFromResponse(data);
    if (data?.profile?.id) {
      setSelectedProfileId(data.profile.id);
      state.currentData = getSelectedProfileData() || data.profile;
    }
    showNotice(`已创建 Profile「${data?.profile?.label || label}」`, 3500, 'success');
    if (isDetailRoute()) {
      fetchDetails({ silent: false });
    }
  } catch (err) {
    state.isMutatingProfile = false;
    if (!err?.isAuthError) showNotice(`创建失败：${err?.message || err}`, 4000, 'error');
    else render();
  }
}

async function handleRenameProfile(profileId) {
  if (isProfileBusy() || !getAuthToken() || !profileId) return;
  const input = document.getElementById(`agy-rename-input-${profileId}`);
  const label = String(input?.value || '').trim();
  if (!label) {
    showNotice('Profile 名称不能为空', 3000, 'error');
    return;
  }

  state.isMutatingProfile = true;
  render();

  try {
    const data = await apiRequest('/_agy/profiles', {
      method: 'PATCH',
      body: { profileId, label },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    state.isMutatingProfile = false;
    state.renamingProfileId = null;
    syncProfilesFromResponse(data);
    if (state.detailsData?.usage && state.detailsData.usage.id === profileId) {
      state.detailsData = {
        ...state.detailsData,
        usage: { ...state.detailsData.usage, label: data?.profile?.label || label },
      };
    }
    showNotice(`已重命名为「${data?.profile?.label || label}」`, 3000, 'success');
  } catch (err) {
    state.isMutatingProfile = false;
    if (!err?.isAuthError) showNotice(`重命名失败：${err?.message || err}`, 4000, 'error');
    else render();
  }
}

async function handleDeleteProfile(profileId) {
  if (isProfileBusy() || !getAuthToken() || !profileId) return;
  state.isMutatingProfile = true;
  render();

  try {
    const data = await apiRequest('/_agy/profiles', {
      method: 'DELETE',
      body: { profileId },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    state.isMutatingProfile = false;
    state.confirmDeleteProfileId = null;
    state.refreshingProfileIds.delete(profileId);
    const wasSelected = state.selectedProfileId === profileId;
    if (wasSelected) {
      setSelectedProfileId('primary');
    }
    syncProfilesFromResponse(data);
    showNotice('已删除隔离 Profile 及其凭证目录', 3500, 'success');
    if (wasSelected && isDetailRoute()) {
      fetchDetails({ silent: false });
    }
  } catch (err) {
    state.isMutatingProfile = false;
    state.confirmDeleteProfileId = null;
    state.refreshingProfileIds.delete(profileId);
    if (!err?.isAuthError) showNotice(`删除失败：${err?.message || err}`, 4000, 'error');
    else render();
  }
}

async function handlePromoteProfile(profileId) {
  if (isProfileBusy() || !getAuthToken() || !profileId) return;
  const target = getProfileById(profileId);
  if (!target || target.isPrimary) return;

  state.promotingProfileId = profileId;
  state.renamingProfileId = null;
  state.confirmDeleteProfileId = null;
  state.addingProfile = false;
  usageReqSeq++;
  detailsReqSeq++;
  render();

  try {
    const data = await apiRequest('/_agy/profiles/promote', {
      method: 'POST',
      body: { profileId },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    state.promotingProfileId = null;
    const prevSelected = state.selectedProfileId;
    const { redirected } = syncProfilesFromResponse(data);
    const shouldFocusPrimary = prevSelected === profileId || prevSelected === 'primary';
    if (shouldFocusPrimary) {
      setSelectedProfileId('primary');
      state.currentData = getSelectedProfileData() || data?.usage || state.currentData;
    }
    state.isLoading = false;
    state.lastFetchMs = Date.now();
    render();
    if (isDetailRoute() && (shouldFocusPrimary || redirected)) {
      await fetchDetails({ silent: true, fresh: true });
    }
    const sourceLabel = data?.sourceProfileLabel || target.label || profileId;
    const backupNote = data?.backupProfile?.label
      ? `（原主号已自动备份至「${data.backupProfile.label}」）`
      : '';
    const usageStatus = data?.usage?.status;
    if (usageStatus === 'error' || (usageStatus === 'stale' && data?.usage?.lastError)) {
      showNotice(
        `已写入「${sourceLabel}」凭证${backupNote}，但主号刷新失败：${data.usage.lastError || '采集异常'}`,
        5500,
        'error'
      );
    } else if (usageStatus === 'ineligible') {
      showNotice(
        `已写入「${sourceLabel}」凭证${backupNote}，但该账号当前受限：${data.usage.lastError || '暂不可用'}`,
        5500,
        'error'
      );
    } else if (usageStatus === 'unauthenticated' && data?.usage?.errorKind === 'expired') {
      showNotice(
        `已写入「${sourceLabel}」凭证${backupNote}，但凭证已过期，请重新授权`,
        5500,
        'error'
      );
    } else {
      showNotice(
        `已将「${sourceLabel}」设为主号${backupNote}，新开 agy / Orca 对话立即生效`,
        5000,
        'success'
      );
    }
  } catch (err) {
    state.promotingProfileId = null;
    if (!err?.isAuthError) {
      showNotice(`切换主号失败：${err?.message || err}`, 5000, 'error');
    } else {
      render();
    }
  }
}

/* Modal Lifecycle */
function stopModalTimers() {
  if (state.modal.ttlTimer) {
    clearInterval(state.modal.ttlTimer);
    state.modal.ttlTimer = null;
  }
  if (state.modal.copiedTimer) {
    clearTimeout(state.modal.copiedTimer);
    state.modal.copiedTimer = null;
  }
}

function removeModalElement() {
  stopModalTimers();
  document.getElementById(MODAL_ID)?.remove();
  if (savedBodyOverflow !== null && document.body?.style) {
    document.body.style.overflow = savedBodyOverflow;
    savedBodyOverflow = null;
  }
  state.modal.open = false;
  state.modal.mode = 'relogin';
  state.modal.creating = false;
  state.modal.newProfileLabel = '';
  state.modal.submitting = false;
}

function updateModalTtlNode() {
  const ttlEl = document.getElementById('agy-auth-ttl');
  if (!ttlEl) return;
  const expired = state.modal.expiresAt && new Date(state.modal.expiresAt).getTime() <= Date.now();
  ttlEl.textContent = formatTtlText(state.modal.expiresAt);
  if (expired && !state.modal.sessionClosed) {
    state.modal.sessionClosed = true;
    state.modal.error = '本次登录链接已过期，请点击“重新生成链接”。';
    renderModal();
  }
}

function ensureModalElement() {
  let modal = document.getElementById(MODAL_ID);
  if (!modal) {
    modal = document.createElement('div');
    modal.id = MODAL_ID;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', '登录或切换 Antigravity 账号');
    modal.addEventListener('click', handleModalClick);
    modal.addEventListener('keydown', handleModalKeydown);
    if (savedBodyOverflow === null && document.body?.style) {
      savedBodyOverflow = document.body.style.overflow || '';
      document.body.style.overflow = 'hidden';
    }
    document.body.appendChild(modal);
  }
  return modal;
}

function renderModal() {
  if (!state.modal.open) {
    removeModalElement();
    return;
  }
  ensureStylesheetLink();
  const modal = ensureModalElement();
  const prevInput = document.getElementById('agy-auth-code-input');
  const savedInputVal = prevInput ? prevInput.value : '';
  const prevNewProfileInput = document.getElementById('agy-modal-new-profile-input');
  const savedNewProfileVal = prevNewProfileInput
    ? prevNewProfileInput.value
    : state.modal.newProfileLabel || '';
  if (state.modal.mode === 'create') {
    state.modal.newProfileLabel = savedNewProfileVal;
  }

  modal.innerHTML = renderModalHtml(state.modal, state.modal.currentEmail, {
    canAddProfile: state.profiles.length < (state.maxProfiles || 20),
  });

  const inputEl = document.getElementById('agy-auth-code-input');
  if (inputEl && savedInputVal && !state.modal.sessionClosed) {
    inputEl.value = savedInputVal;
  }
  const newProfileEl = document.getElementById('agy-modal-new-profile-input');
  if (newProfileEl && savedNewProfileVal) {
    newProfileEl.value = savedNewProfileVal;
  }

  stopModalTimers();
  if (
    state.modal.mode !== 'create' &&
    state.modal.phase === 'ready' &&
    state.modal.expiresAt &&
    !state.modal.sessionClosed
  ) {
    state.modal.ttlTimer = setInterval(updateModalTtlNode, 1000);
  }
}

async function copyAuthUrl(btn) {
  const url = state.modal.authUrl;
  if (!url) return;
  let ok = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand('copy');
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (ok) {
    state.modal.copied = true;
    if (btn) btn.textContent = '已复制 ✓';
    if (state.modal.copiedTimer) clearTimeout(state.modal.copiedTimer);
    state.modal.copiedTimer = setTimeout(() => {
      state.modal.copied = false;
      const currentBtn = document.getElementById('agy-copy-oauth-btn');
      if (currentBtn) currentBtn.textContent = '复制链接';
    }, 2000);
  } else {
    showNotice('复制失败，请长按“打开 Google 授权页”手动复制链接', 3500, 'error');
  }
}

async function startFreshLoginSession(targetProfileId) {
  if (!getAuthToken()) {
    removeModalElement();
    return;
  }
  const profileId = targetProfileId || state.modal.profileId || state.selectedProfileId || 'primary';
  const prof = getProfileById(profileId) || state.currentData;
  Object.assign(state.modal, {
    open: true,
    mode: 'relogin',
    creating: false,
    newProfileLabel: '',
    profileId,
    profileLabel: prof?.label || state.modal.profileLabel || profileId,
    isPrimary: prof ? Boolean(prof.isPrimary) : profileId === 'primary',
    currentEmail: prof?.accountEmail || null,
    phase: 'loading',
    sessionId: null,
    authUrl: null,
    expiresAt: null,
    submitting: false,
    sessionClosed: false,
    error: '',
    copied: false,
  });
  renderModal();

  try {
    const data = await apiRequest('/_agy/auth/start', {
      method: 'POST',
      body: { profileId },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) {
      return;
    }
    if (!data?.authUrl || !data?.sessionId) throw new Error('未获取到有效授权链接');
    Object.assign(state.modal, {
      phase: 'ready',
      profileId: data.profileId || profileId,
      profileLabel: data.profileLabel || state.modal.profileLabel,
      sessionId: data.sessionId,
      authUrl: data.authUrl,
      expiresAt: data.expiresAt,
      sessionClosed: false,
      error: '',
    });
    renderModal();
  } catch (err) {
    if (err?.isAuthError) return;
    if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) {
      return;
    }
    state.modal.phase = 'ready';
    state.modal.sessionClosed = true;
    state.modal.error = `生成登录链接失败：${err?.message || err}`;
    renderModal();
  }
}

async function openSwitchModal(targetProfileId = null) {
  if (!getAuthToken()) return;
  const profileId = targetProfileId || state.selectedProfileId || 'primary';
  const prof = getProfileById(profileId) || state.currentData;

  Object.assign(state.modal, {
    open: true,
    mode: 'relogin',
    creating: false,
    newProfileLabel: '',
    profileId,
    profileLabel: prof?.label || profileId,
    isPrimary: prof ? Boolean(prof.isPrimary) : profileId === 'primary',
    currentEmail: prof?.accountEmail || null,
    phase: 'loading',
    error: '',
    sessionClosed: false,
    copied: false,
  });
  renderModal();

  try {
    const status = await apiRequest(
      `/_agy/auth/status?profile=${encodeURIComponent(profileId)}`,
      { onUnauthorized: makeUnauthorizedHandler() }
    );
    if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) {
      return;
    }
    const remainingMs = status?.expiresAt ? new Date(status.expiresAt).getTime() - Date.now() : 0;
    if (
      status?.active &&
      status?.profileId === profileId &&
      status?.authUrl &&
      status?.sessionId &&
      !status?.submitting &&
      remainingMs > 10_000
    ) {
      Object.assign(state.modal, {
        phase: 'ready',
        sessionId: status.sessionId,
        authUrl: status.authUrl,
        expiresAt: status.expiresAt,
        currentEmail: status.accountEmail || state.modal.currentEmail,
        submitting: false,
        sessionClosed: false,
      });
      renderModal();
      return;
    }
  } catch (err) {
    if (err?.isAuthError) return;
  }

  if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) {
    return;
  }
  await startFreshLoginSession(profileId);
}

async function switchModalMode(mode) {
  if (!mode || mode === state.modal.mode || state.modal.submitting || state.modal.creating) return;
  if (mode === 'create') {
    stopModalTimers();
    state.modal.mode = 'create';
    state.modal.error = '';
    state.modal.newProfileLabel = '';
    state.modal.sessionId = null;
    state.modal.authUrl = null;
    state.modal.expiresAt = null;
    state.modal.sessionClosed = false;
    renderModal();
    setTimeout(() => document.getElementById('agy-modal-new-profile-input')?.focus(), 0);
    if (getAuthToken()) {
      apiRequest('/_agy/auth/cancel', { method: 'POST' }).catch(() => {});
    }
    return;
  }
  if (mode === 'relogin') {
    await openSwitchModal(state.modal.profileId);
  }
}

async function createProfileAndStartLogin() {
  if (state.modal.creating || state.modal.submitting) return;
  if (!getAuthToken()) {
    removeModalElement();
    return;
  }
  const input = document.getElementById('agy-modal-new-profile-input');
  const label = String(input?.value || state.modal.newProfileLabel || '').trim();
  if (!label) {
    state.modal.error = '请输入新 Profile 名称';
    renderModal();
    setTimeout(() => document.getElementById('agy-modal-new-profile-input')?.focus(), 0);
    return;
  }

  state.modal.creating = true;
  state.modal.newProfileLabel = label;
  state.modal.error = '';
  renderModal();

  try {
    const data = await apiRequest('/_agy/profiles', {
      method: 'POST',
      body: { label },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    syncProfilesFromResponse(data);
    const newProfile = data?.profile;
    if (newProfile?.id) {
      setSelectedProfileId(newProfile.id);
      state.currentData = getSelectedProfileData() || newProfile;
      render();
      if (isDetailRoute()) {
        fetchDetails({ silent: true });
      }
    }
    state.modal.creating = false;
    state.modal.mode = 'relogin';
    state.modal.newProfileLabel = '';
    await startFreshLoginSession(newProfile?.id || state.selectedProfileId);
  } catch (err) {
    if (err?.isAuthError) return;
    state.modal.creating = false;
    state.modal.error = `创建失败：${err?.message || err}`;
    renderModal();
  }
}

async function submitAuthCode() {
  if (state.modal.submitting || state.modal.sessionClosed) return;
  if (!getAuthToken()) {
    removeModalElement();
    return;
  }

  const code = String(document.getElementById('agy-auth-code-input')?.value || '').trim();
  if (!code) {
    state.modal.error = '请先粘贴授权码或完整回调链接';
    renderModal();
    return;
  }

  const targetProfileId = state.modal.profileId || 'primary';
  state.modal.submitting = true;
  state.modal.error = '';
  renderModal();

  try {
    const data = await apiRequest('/_agy/auth/submit', {
      method: 'POST',
      body: { profileId: targetProfileId, sessionId: state.modal.sessionId, code },
      onUnauthorized: makeUnauthorizedHandler(),
    });
    state.modal.submitting = false;
    state.modal.phase = 'success';
    state.modal.newEmail = data.accountEmail || null;
    const { redirected } = syncProfilesFromResponse(data);

    if (redirected) {
      state.expandedModelIds.clear();
      state.isLoading = false;
      state.lastFetchMs = Date.now();
      render();
      if (isDetailRoute()) {
        fetchDetails({ silent: true, fresh: false });
      }
    } else if (targetProfileId === state.selectedProfileId) {
      state.expandedModelIds.clear();
      if (data.usage) {
        state.currentData = getSelectedProfileData() || data.usage;
        state.isLoading = false;
        state.lastFetchMs = Date.now();
        if (state.detailsData) state.detailsData = { ...state.detailsData, usage: state.currentData };
        render();
      } else {
        fetchUsage({ silent: true });
      }
      if (isDetailRoute()) {
        fetchDetails({ silent: true, fresh: true });
      }
    } else {
      render();
    }
    renderModal();
  } catch (err) {
    if (err?.isAuthError) return;
    state.modal.submitting = false;
    state.modal.sessionClosed = true;
    state.modal.error = `授权失败：${err?.message || err}（请点击“重新生成链接”再试）`;
    renderModal();
  }
}

async function cancelAndCloseModal() {
  const hasToken = Boolean(getAuthToken());
  removeModalElement();
  if (!hasToken) return;
  try {
    await apiRequest('/_agy/auth/cancel', { method: 'POST' });
  } catch {
    // Best-effort backend cleanup.
  }
}

/* Single-Point Event Delegation */
function handleHostClick(e) {
  const link = e.target?.closest?.('a[href]');
  if (link) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (link.dataset.action === 'open-codex-detail') {
      e.preventDefault();
      openCodexDetail();
    } else if (link.dataset.action === 'close-codex-detail') {
      e.preventDefault();
      closeCodexDetail();
    }
    return;
  }
  const el = e.target?.closest?.('[data-action]');
  if (!el || el.disabled || el.getAttribute?.('disabled') !== null) return;

  const action = el.getAttribute('data-action');
  const value = el.getAttribute('data-value');

  switch (action) {
    case 'select-profile':
      selectProfile(value);
      break;
    case 'open-detail':
      openDetailView();
      break;
    case 'close-detail':
      closeDetailView();
      break;
    case 'open-switch':
      openSwitchModal(state.selectedProfileId);
      break;
    case 'open-switch-for-profile':
      openSwitchModal(value);
      break;
    case 'refresh':
      handleManualRefresh();
      break;
    case 'refresh-codex':
      fetchCodexUsage({ force: true });
      break;
    case 'codex-wakeup':
      handleCodexWakeup();
      break;
    case 'codex-auto-weekly-toggle':
      toggleCodexAutoWeekly();
      break;
    case 'select-codex-account':
      selectCodexAccount(value);
      break;
    case 'codex-scheduling':
      changeCodexAccount();
      break;
    case 'codex-recover':
      if (value) changeCodexAccount(value);
      break;
    case 'codex-reset-ask':
      if (codexSession) codexSession.resetExpectedCredits = codexSession.data?.resetCredits ?? null;
      render();
      break;
    case 'codex-reset-cancel':
      if (codexSession) codexSession.resetExpectedCredits = null;
      render();
      break;
    case 'codex-reset-confirm':
      resetCodexQuota();
      break;
    case 'codex-reset-ack-ask':
      if (codexSession) {
        codexSession.confirmResetAck = codexSession.accountId;
        render();
      }
      break;
    case 'codex-reset-ack-cancel':
      if (codexSession) {
        codexSession.confirmResetAck = null;
        render();
      }
      break;
    case 'codex-reset-ack-confirm':
      acknowledgeCodexResetAction();
      break;
    case 'codex-models':
      if (codexSession) {
        codexSession.modelsOpen = !codexSession.modelsOpen;
        render();
      }
      break;
    case 'codex-day':
      if (codexSession) {
        codexSession.selectedDay = value;
        render();
      }
      break;
    case 'codex-metric':
      if (codexSession) {
        codexSession.metric = value;
        render();
      }
      break;
    case 'set-chart-window':
      if (value && value !== state.chartWindow) {
        state.chartWindow = value;
        render();
      }
      break;
    case 'set-chart-range':
      if (value && value !== state.chartRange) {
        state.chartRange = value;
        render();
      }
      break;
    case 'toggle-g1':
      updateSettingsPatch({ useG1Credits: !state.currentData?.useG1Credits });
      break;
    case 'wakeup-pool':
      if (value) handleWakeupPool(value);
      break;
    case 'toggle-auto-weekly-wakeup':
      updateWakeupConfigPatch({ enabled: !state.wakeupConfig?.enabled });
      break;
    case 'set-auto-weekly-pools':
      if (value === 'all' || value === 'gemini') {
        const nextPools = value === 'all' ? ['gemini', '3p'] : ['gemini'];
        const curPools = Array.isArray(state.wakeupConfig?.pools) ? state.wakeupConfig.pools : ['gemini'];
        const isSame = curPools.length === nextPools.length && curPools.includes('3p') === nextPools.includes('3p');
        if (!isSame) updateWakeupConfigPatch({ pools: nextPools });
      }
      break;
    case 'toggle-models-expand':
      state.modelsExpanded = !state.modelsExpanded;
      render();
      break;
    case 'set-model-filter':
      if (value && value !== state.modelFilter) {
        state.modelFilter = value;
        render();
      }
      break;
    case 'set-model': {
      const activeLower = String(state.currentData?.activeModel || '').trim().toLowerCase();
      if (value && value.trim().toLowerCase() !== activeLower) {
        updateSettingsPatch({ model: value });
      }
      break;
    }
    case 'toggle-model-detail':
      if (value) {
        if (state.expandedModelIds.has(value)) state.expandedModelIds.delete(value);
        else state.expandedModelIds.add(value);
        render();
      }
      break;
    case 'compact':
      handleCompact(el.getAttribute('data-dry-run') === 'true');
      break;
    case 'toggle-convs':
      state.conversationsExpanded = !state.conversationsExpanded;
      render();
      break;
    case 'profile-add-open':
      state.addingProfile = true;
      state.renamingProfileId = null;
      state.confirmDeleteProfileId = null;
      render();
      setTimeout(() => document.getElementById('agy-add-profile-input')?.focus(), 0);
      break;
    case 'profile-add-cancel':
      state.addingProfile = false;
      render();
      break;
    case 'profile-add-submit':
      handleAddProfile();
      break;
    case 'profile-rename-open':
      state.renamingProfileId = value || null;
      state.addingProfile = false;
      state.confirmDeleteProfileId = null;
      render();
      setTimeout(() => {
        const inp = document.getElementById(`agy-rename-input-${value}`);
        inp?.focus();
        inp?.select?.();
      }, 0);
      break;
    case 'profile-rename-cancel':
      state.renamingProfileId = null;
      render();
      break;
    case 'profile-rename-submit':
      handleRenameProfile(value);
      break;
    case 'profile-delete-ask':
      state.confirmDeleteProfileId = value || null;
      state.renamingProfileId = null;
      state.addingProfile = false;
      render();
      break;
    case 'profile-delete-cancel':
      state.confirmDeleteProfileId = null;
      render();
      break;
    case 'profile-delete-confirm':
      handleDeleteProfile(value);
      break;
    case 'profile-promote':
      if (value) handlePromoteProfile(value);
      break;
    default:
      break;
  }
}

function handleHostChange(e) {
  const el = e.target?.closest?.('[data-action="select-model"]');
  if (el?.value) {
    updateSettingsPatch({ model: el.value });
  }
}

function handleHostKeydown(e) {
  if (e.key === 'Enter' && e.target?.id === 'agy-add-profile-input') {
    e.preventDefault();
    handleAddProfile();
    return;
  }
  if (e.key === 'Enter' && e.target?.classList?.contains('agy-rename-input')) {
    e.preventDefault();
    const pid = e.target.getAttribute('data-profile-id');
    if (pid) handleRenameProfile(pid);
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (e.target?.closest?.('button, a, select, input')) return;
  const el = e.target?.closest?.('[data-action="open-detail"]');
  if (el) {
    e.preventDefault();
    openDetailView();
  }
}

function handleModalClick(e) {
  const modal = document.getElementById(MODAL_ID);
  if (e.target === modal && !state.modal.submitting && !state.modal.creating) {
    cancelAndCloseModal();
    return;
  }
  const el = e.target?.closest?.('[data-action]');
  if (!el || el.disabled) return;

  switch (el.getAttribute('data-action')) {
    case 'modal-close':
      if (!state.modal.submitting && !state.modal.creating) removeModalElement();
      break;
    case 'modal-cancel':
      if (!state.modal.submitting && !state.modal.creating) cancelAndCloseModal();
      break;
    case 'modal-mode':
      switchModalMode(el.getAttribute('data-value'));
      break;
    case 'modal-create-and-login':
      createProfileAndStartLogin();
      break;
    case 'modal-copy':
      copyAuthUrl(el);
      break;
    case 'modal-regen':
      startFreshLoginSession(state.modal.profileId);
      break;
    case 'modal-submit':
      submitAuthCode();
      break;
    default:
      break;
  }
}

function handleModalKeydown(e) {
  if (
    e.key === 'Enter' &&
    e.target?.id === 'agy-modal-new-profile-input' &&
    !state.modal.creating &&
    !state.modal.submitting
  ) {
    e.preventDefault();
    createProfileAndStartLogin();
    return;
  }
  if (
    e.key === 'Enter' &&
    e.target?.id === 'agy-auth-code-input' &&
    !state.modal.submitting &&
    !state.modal.sessionClosed
  ) {
    e.preventDefault();
    submitAuthCode();
  }
}

/* Timers & Route Sync */
function startTimers() {
  if (!state.pollTimer) {
    state.pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !document.getElementById(HOST_ID)) return;
      fetchCodexUsage();
      if (!isCodexDetailRoute() && !state.refreshingProfileIds.has(state.selectedProfileId || 'primary')) {
        if (isDetailRoute()) fetchDetails({ silent: true });
        else fetchUsage({ silent: true });
      }
    }, POLL_MS);
  }
  if (!state.tickTimer) {
    state.tickTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && document.getElementById(HOST_ID) &&
        (state.currentData || codexSession?.data)) {
        const tag = document.activeElement?.tagName;
        if (tag !== 'SELECT' && tag !== 'INPUT') render();
      }
    }, TICK_MS);
  }
}

function stopTimers() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
  if (state.tickTimer) {
    clearInterval(state.tickTimer);
    state.tickTimer = null;
  }
}

function syncMount() {
  const token = getAuthToken();
  const codexSessionChanged = token !== (codexSession?.token ?? null);
  if (codexSessionChanged) {
    let accountId = null;
    let admin = false;
    if (token) {
      try {
        accountId = localStorage.getItem(CODEX_ACCOUNT_STORAGE_KEY);
        const auth = JSON.parse(localStorage.getItem(AUTH_STORAGE_KEY));
        admin = (auth?.record ?? auth?.model)?.role === 'admin';
      } catch {
        // Storage can be unavailable in private browsing.
      }
    }
    codexSession = token ? { token, accountId, admin, accounts: null, data: null, error: null,
      loading: false, lastFetchMs: 0, cache: new Map() } : null;
  }
  if (!token && state.modal.open) removeModalElement();

  const wrapper = document.querySelector('#app > div[style*="--container"]');
  const inDetail = isDetailRoute();
  const inCodexDetail = isCodexDetailRoute();
  const shouldShow = Boolean(wrapper && token && isHomePathname());
  const existing = document.getElementById(HOST_ID);
  const beszelMain = findBeszelMain(wrapper, existing);

  if (beszelMain) {
    if (shouldShow && (inDetail || inCodexDetail)) beszelMain.setAttribute('data-agy-hidden', 'true');
    else beszelMain.removeAttribute('data-agy-hidden');
  }

  if (shouldShow) {
    ensureStylesheetLink();
    const targetMode = inDetail ? 'detail' : inCodexDetail ? 'codex' : 'overview';
    const prevMode = existing?.getAttribute('data-agy-mode');

    if (!existing) {
      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('data-agy-mode', targetMode);
      host.addEventListener('click', handleHostClick);
      host.addEventListener('change', handleHostChange);
      host.addEventListener('keydown', handleHostKeydown);
      wrapper.appendChild(host);
      render();
      startTimers();
      if (inDetail) {
        if (!state.detailsData || Date.now() - state.lastDetailsFetchMs > 15_000) fetchDetails();
      } else if (!inCodexDetail && (!state.currentData || Date.now() - state.lastFetchMs > 15_000)) {
        fetchUsage();
      }
    } else {
      if (existing.parentElement !== wrapper) wrapper.appendChild(existing);
      if (codexSessionChanged && prevMode === targetMode) render();
      if (prevMode !== targetMode) {
        existing.setAttribute('data-agy-mode', targetMode);
        render();
        if (inDetail && (!state.detailsData || Date.now() - state.lastDetailsFetchMs > 15_000)) {
          fetchDetails();
        } else if (targetMode === 'overview' && (!state.currentData || Date.now() - state.lastFetchMs > 15_000)) {
          fetchUsage({ silent: true });
        }
      }
    }
    if (!inDetail && document.visibilityState === 'visible') fetchCodexUsage();
  } else if (existing) {
    existing.remove();
    stopTimers();
  }
}

function scheduleSync() {
  if (syncQueued) return;
  syncQueued = true;
  Promise.resolve().then(() => {
    syncQueued = false;
    syncMount();
  });
}

function wrapHistory(methodName) {
  const orig = history[methodName];
  history[methodName] = function () {
    const result = orig.apply(this, arguments);
    setTimeout(syncMount, 0);
    return result;
  };
}

function init() {
  wrapHistory('pushState');
  wrapHistory('replaceState');
  window.addEventListener('popstate', syncMount);
  window.addEventListener('hashchange', syncMount);
  window.addEventListener('storage', (e) => {
    if (!e.key || e.key === AUTH_STORAGE_KEY) syncMount();
  });

  // Let the top navigation return to the overview from either usage page.
  document.addEventListener('click', (e) => {
    if ((!isDetailRoute() && !isCodexDetailRoute()) || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const link = e.target?.closest?.('a[href]');
    if (!link) return;
    const wrapper = document.querySelector('#app > div[style*="--container"]');
    const navbar = wrapper?.firstElementChild;
    if (!navbar || !navbar.contains(link)) return;

    const rawHref = link.getAttribute('href') || '';
    let targetPath = rawHref;
    try {
      const u = new URL(link.href || rawHref, window.location.origin);
      if (u.origin !== window.location.origin) return;
      targetPath = u.pathname;
    } catch {
      // Keep rawHref.
    }
    if (targetPath === '/' || targetPath === '') {
      e.preventDefault();
      if (isCodexDetailRoute()) closeCodexDetail();
      else closeDetailView();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.modal.open && !state.modal.submitting && !state.modal.creating) {
      if (state.modal.phase === 'success') removeModalElement();
      else cancelAndCloseModal();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncMount();
      if (
        document.getElementById(HOST_ID) && !isCodexDetailRoute() &&
        !state.refreshingProfileIds.has(state.selectedProfileId || 'primary')
      ) {
        if (isDetailRoute()) fetchDetails({ silent: true });
        else fetchUsage({ silent: true });
      }
      if (state.modal.open && state.modal.phase === 'ready') {
        updateModalTtlNode();
      }
    }
  });

  const appEl = document.getElementById('app');
  if (appEl) {
    const observer = new MutationObserver(scheduleSync);
    observer.observe(appEl, { childList: true, subtree: true });
  }

  syncMount();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
}
