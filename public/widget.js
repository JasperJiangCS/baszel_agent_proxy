import {
  getAuthToken,
  isBeszelAdmin,
  onAssetVersionMismatch,
  setClientAssetVersion,
} from './api.js';
import { createAgyController } from './agy/controller.js';
import { renderDetailHtml, renderOverviewHtml } from './agy/view.js';
import { createSub2ApiController } from './sub2api/controller.js';
import { renderSub2ApiHtml } from './sub2api/view.js';
import { renderHostWithPreservedScroll, renderVersionBannerHtml } from './ui/shared.js';

const HOST_ID = 'agy-usage-host';
const STYLE_ID = 'agy-usage-style';
const TOAST_ID = 'agy-toast';
const DETAIL_HASH = '#antigravity';
const SUB2API_HASH = '#sub2api';
const LEGACY_CODEX_HASH = '#codex';
const AUTH_STORAGE_KEY = 'pocketbase_auth';
const POLL_MS = 60_000;
const TICK_MS = 30_000;

let clientVersion = null;
try {
  clientVersion = new URL(import.meta.url).searchParams.get('v');
} catch {
  clientVersion = null;
}
setClientAssetVersion(clientVersion);

let staleServerVersion = null;
let noticeTimer = null;
let pollTimer = null;
let tickTimer = null;
let syncQueued = false;

let agyCtrl;
let sub2apiCtrl;

function canUseLocalAgy() {
  return Boolean(getAuthToken() && isBeszelAdmin() && !agyCtrl?.state?.forbidden);
}

function isHomePathname() {
  const p = window.location.pathname || '/';
  return p === '/' || p === '';
}

function isDetailRoute() {
  return isHomePathname() && window.location.hash === DETAIL_HASH && canUseLocalAgy();
}

function isSub2ApiDetailRoute() {
  return (
    isHomePathname() &&
    (window.location.hash === SUB2API_HASH || window.location.hash === LEGACY_CODEX_HASH)
  );
}

function isOverviewRoute() {
  return isHomePathname() && !isDetailRoute() && !isSub2ApiDetailRoute();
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
  if (document.getElementById(STYLE_ID) || document.querySelector?.('link[href^="/_agy/styles.css"]')) {
    return;
  }
  const link = document.createElement('link');
  link.id = STYLE_ID;
  link.rel = 'stylesheet';
  link.href = clientVersion ? `/_agy/styles.css?v=${encodeURIComponent(clientVersion)}` : '/_agy/styles.css';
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

function showNotice(msg, durationMs = 4000, tone = 'info') {
  agyCtrl.state.noticeText = msg;
  if (noticeTimer) clearTimeout(noticeTimer);
  render();
  renderToastElement(msg, tone);
  noticeTimer = setTimeout(() => {
    agyCtrl.state.noticeText = '';
    noticeTimer = null;
    removeToastElement();
    render();
  }, durationMs);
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
      window.dispatchEvent(new StorageEvent('storage', { key: AUTH_STORAGE_KEY }));
    } catch {
      // Ignore storage errors.
    }
  }
  if (noticeTimer) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  removeToastElement();
  agyCtrl.clearOnUnauthorized();
  sub2apiCtrl.clearSession();
  syncMount();
}

agyCtrl = createAgyController({
  isDetailRoute,
  ensureStylesheetLink,
  render,
  showNotice,
  onUnauthorized: handleUnauthorized,
  onForbidden: () => {
    if (window.location.hash === DETAIL_HASH) {
      history.replaceState(null, '', '/');
    }
    syncMount();
  },
});

sub2apiCtrl = createSub2ApiController({
  isSub2ApiDetailRoute,
  isOverviewRoute,
  render,
  showNotice,
  onUnauthorized: handleUnauthorized,
});

onAssetVersionMismatch((serverVersion) => {
  if (staleServerVersion === serverVersion) return;
  staleServerVersion = serverVersion;
  render();
});

function render() {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  const agyAllowed = canUseLocalAgy();
  const detailMode = isDetailRoute();
  const sub2apiDetail = !detailMode && isSub2ApiDetailRoute();
  const session = sub2apiCtrl.getSession();
  const sub2apiHtml = !detailMode && session ? renderSub2ApiHtml(session, { detail: sub2apiDetail }) : '';
  const agyOverviewHtml = agyAllowed ? renderOverviewHtml(agyCtrl.state) : '';
  const bannerHtml = renderVersionBannerHtml(staleServerVersion);
  const html =
    bannerHtml +
    (detailMode ? renderDetailHtml(agyCtrl.state) : sub2apiDetail ? sub2apiHtml : agyOverviewHtml + sub2apiHtml);

  renderHostWithPreservedScroll(host, {
    detailMode,
    sub2apiDetail,
    html,
    selectedProfileId: agyCtrl.state.selectedProfileId || 'primary',
    activeElement: document.activeElement,
  });
}

function openSub2ApiDetail() {
  if (!getAuthToken() || isSub2ApiDetailRoute()) return;
  history.pushState({ agyView: 'sub2api' }, '', `/${SUB2API_HASH}`);
  syncMount();
  window.scrollTo?.(0, 0);
}

function closeSub2ApiDetail() {
  if (history.state?.agyView === 'sub2api' || history.state?.agyView === 'codex') {
    history.back();
    return;
  }
  history.replaceState(null, '', '/');
  syncMount();
  window.scrollTo?.(0, 0);
}

function openDetailView() {
  if (!canUseLocalAgy()) return;
  if (!isDetailRoute()) history.pushState({ agyView: 'detail' }, '', `/${DETAIL_HASH}`);
  syncMount();
  window.scrollTo?.(0, 0);
  agyCtrl.fetchDetails();
}

function closeDetailView() {
  if (window.location.hash === DETAIL_HASH) {
    if (window.history?.state?.agyView === 'detail' && typeof window.history.back === 'function') {
      window.history.back();
      setTimeout(() => {
        if (window.location.hash === DETAIL_HASH) {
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

function handleHostClick(e) {
  const link = e.target?.closest?.('a[href]');
  if (link) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    if (link.dataset.action === 'open-sub2api-detail') {
      e.preventDefault();
      openSub2ApiDetail();
    } else if (link.dataset.action === 'close-sub2api-detail') {
      e.preventDefault();
      closeSub2ApiDetail();
    }
    return;
  }

  const el = e.target?.closest?.('[data-action]');
  if (!el || el.disabled || el.getAttribute?.('disabled') !== null) return;
  const action = el.getAttribute('data-action');
  const value = el.getAttribute('data-value');

  if (action === 'reload-page') {
    window.location.reload();
    return;
  }
  if (action === 'open-detail') {
    openDetailView();
    return;
  }
  if (action === 'close-detail') {
    closeDetailView();
    return;
  }
  if (sub2apiCtrl.handleAction(action, value)) return;
  if (canUseLocalAgy()) agyCtrl.handleAction(action, value, el);
}

function handleHostChange(e) {
  if (!canUseLocalAgy()) return;
  const el = e.target?.closest?.('[data-action="select-model"]');
  if (el?.value) agyCtrl.updateSettingsPatch({ model: el.value });
}

function handleHostKeydown(e) {
  if (!canUseLocalAgy()) return;
  if (e.key === 'Enter' && e.target?.id === 'agy-add-profile-input') {
    e.preventDefault();
    agyCtrl.handleAddProfile();
    return;
  }
  if (e.key === 'Enter' && e.target?.classList?.contains('agy-rename-input')) {
    e.preventDefault();
    const pid = e.target.getAttribute('data-profile-id');
    if (pid) agyCtrl.handleRenameProfile(pid);
    return;
  }
  if (e.key !== 'Enter' && e.key !== ' ') return;
  if (e.target?.closest?.('button, a, select, input')) return;
  if (e.target?.closest?.('[data-action="open-detail"]')) {
    e.preventDefault();
    openDetailView();
  }
}

function isOwnHostMutation(m, host) {
  if (!host) return false;
  if (m.target === host || host.contains(m.target)) return true;
  const touched = [...m.addedNodes, ...m.removedNodes];
  return touched.length > 0 && touched.every((n) => n === host);
}

function startTimers() {
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      if (document.visibilityState !== 'visible' || !document.getElementById(HOST_ID)) return;
      sub2apiCtrl.fetchUsage();
      if (
        canUseLocalAgy() &&
        !isSub2ApiDetailRoute() &&
        !agyCtrl.state.refreshingProfileIds.has(agyCtrl.state.selectedProfileId || 'primary')
      ) {
        if (isDetailRoute()) agyCtrl.fetchDetails({ silent: true });
        else agyCtrl.fetchUsage({ silent: true });
      }
    }, POLL_MS);
  }
  if (!tickTimer) {
    tickTimer = setInterval(() => {
      if (
        document.visibilityState === 'visible' &&
        document.getElementById(HOST_ID) &&
        ((canUseLocalAgy() && agyCtrl.state.currentData) || sub2apiCtrl.getSession()?.data)
      ) {
        const tag = document.activeElement?.tagName;
        if (tag !== 'SELECT' && tag !== 'INPUT' && tag !== 'TEXTAREA') render();
      }
    }, TICK_MS);
  }
}

function stopTimers() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function syncMount() {
  const token = getAuthToken();
  const prevToken = sub2apiCtrl.getSession()?.token ?? null;
  const authChanged = token !== prevToken;
  const sub2apiChanged = sub2apiCtrl.syncToken(token);
  if (authChanged) {
    agyCtrl.clearOnUnauthorized();
  } else if (!isBeszelAdmin() && (agyCtrl.state.currentData || agyCtrl.state.modal.open)) {
    agyCtrl.clearOnUnauthorized();
  }
  if (!token && agyCtrl.state.modal.open) agyCtrl.modal.remove();

  const wrapper = document.querySelector('#app > div[style*="--container"]');
  const agyAllowed = canUseLocalAgy();
  const inDetail = isDetailRoute();
  const inSub2ApiDetail = isSub2ApiDetailRoute();
  const shouldShow = Boolean(wrapper && token && isHomePathname());
  const existing = document.getElementById(HOST_ID);
  const beszelMain = findBeszelMain(wrapper, existing);

  if (beszelMain) {
    if (shouldShow && (inDetail || inSub2ApiDetail)) beszelMain.setAttribute('data-agy-hidden', 'true');
    else beszelMain.removeAttribute('data-agy-hidden');
  }

  if (shouldShow) {
    ensureStylesheetLink();
    const targetMode = inDetail ? 'detail' : inSub2ApiDetail ? 'sub2api' : 'overview';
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
      if (agyAllowed) {
        if (inDetail) {
          if (!agyCtrl.state.detailsData || Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000) {
            agyCtrl.fetchDetails();
          }
        } else if (!inSub2ApiDetail && (!agyCtrl.state.currentData || Date.now() - agyCtrl.state.lastFetchMs > 15_000)) {
          agyCtrl.fetchUsage();
        }
      }
    } else {
      if (existing.parentElement !== wrapper) wrapper.appendChild(existing);
      if (sub2apiChanged && prevMode === targetMode) render();
      if (prevMode !== targetMode) {
        existing.setAttribute('data-agy-mode', targetMode);
        render();
        if (agyAllowed) {
          if (inDetail && (!agyCtrl.state.detailsData || Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000)) {
            agyCtrl.fetchDetails();
          } else if (targetMode === 'overview' && (!agyCtrl.state.currentData || Date.now() - agyCtrl.state.lastFetchMs > 15_000)) {
            agyCtrl.fetchUsage({ silent: true });
          }
        }
      } else if ((authChanged || sub2apiChanged) && agyAllowed && !inSub2ApiDetail) {
        if (inDetail && !agyCtrl.state.detailsData && Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000) {
          agyCtrl.fetchDetails();
        } else if (!inDetail && !agyCtrl.state.currentData && Date.now() - agyCtrl.state.lastFetchMs > 15_000) {
          agyCtrl.fetchUsage();
        }
      }
    }
    if (!inDetail && document.visibilityState === 'visible') sub2apiCtrl.fetchUsage();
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
    scheduleSync();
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

  document.addEventListener('click', (e) => {
    if ((!isDetailRoute() && !isSub2ApiDetailRoute()) || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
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
      if (isSub2ApiDetailRoute()) closeSub2ApiDetail();
      else closeDetailView();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && agyCtrl.state.modal.open && !agyCtrl.state.modal.submitting && !agyCtrl.state.modal.creating) {
      if (agyCtrl.state.modal.phase === 'success') agyCtrl.modal.remove();
      else agyCtrl.modal.cancelAndClose();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncMount();
      if (
        canUseLocalAgy() &&
        document.getElementById(HOST_ID) &&
        !isSub2ApiDetailRoute() &&
        !agyCtrl.state.refreshingProfileIds.has(agyCtrl.state.selectedProfileId || 'primary')
      ) {
        if (isDetailRoute()) agyCtrl.fetchDetails({ silent: true });
        else agyCtrl.fetchUsage({ silent: true });
      }
      if (agyCtrl.state.modal.open && agyCtrl.state.modal.phase === 'ready') {
        agyCtrl.modal.updateTtlNode();
      }
    }
  });

  const appEl = document.getElementById('app');
  if (appEl) {
    const observer = new MutationObserver((mutations) => {
      const host = document.getElementById(HOST_ID);
      if (host && mutations.every((m) => isOwnHostMutation(m, host))) return;
      scheduleSync();
    });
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
