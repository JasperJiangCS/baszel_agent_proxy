import { bindControls } from './ui/controls.js';
import {
  getAuthToken,
  isBeszelAdmin,
  onAssetVersionMismatch,
  setClientAssetVersion,
} from './api.js';
import { createAgyController } from './agy/controller.js';
import { renderDetailHtml, renderOverviewHtml } from './agy/view.js';
import { createGeminiController } from './gemini/controller.js';
import { renderGeminiHtml } from './gemini/view.js';
import { createSub2ApiController } from './sub2api/controller.js';
import { renderSub2ApiHtml } from './sub2api/view.js';
import { panels } from './ui/panel.js';
import { watchEntrances } from './ui/motion.js';
import { attachAccountGestures } from './ui/interactions.js';
import { renderHostWithPreservedScroll } from './ui/renderer.js';
import { renderVersionBannerHtml } from './ui/shared.js';

const HOST_ID = 'agy-usage-host';
const STYLE_ID = 'agy-usage-style';
const TOAST_ID = 'agy-toast';
const DETAIL_HASH = panels.agy.hash;
const SUB2API_HASH = panels.sub2api.hash;
const GEMINI_HASH = panels.gemini.hash;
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
let hostEvents = null;
let observePanels = null;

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

function isGeminiDetailRoute() {
  return isHomePathname() && window.location.hash === GEMINI_HASH && isBeszelAdmin();
}

function isOverviewRoute() {
  return isHomePathname() && !isDetailRoute() && !isSub2ApiDetailRoute() && !isGeminiDetailRoute();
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
  if (noticeTimer) clearTimeout(noticeTimer);
  render();
  renderToastElement(msg, tone);
  noticeTimer = setTimeout(() => {
    noticeTimer = null;
    removeToastElement();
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
  geminiCtrl.syncToken(null);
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

const geminiCtrl = createGeminiController({
  render,
  isDetail: isGeminiDetailRoute,
  isVisible: () => document.visibilityState === 'visible' && Boolean(document.getElementById(HOST_ID)) &&
    (isOverviewRoute() || isGeminiDetailRoute()),
  onUnauthorized: handleUnauthorized,
});

onAssetVersionMismatch((serverVersion) => {
  if (staleServerVersion === serverVersion) return;
  staleServerVersion = serverVersion;
  render();
});

function render({ routeChanged = false } = {}) {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  const detailMode = isDetailRoute();
  const sub2apiDetail = isSub2ApiDetailRoute();
  const geminiDetail = isGeminiDetailRoute();
  const session = sub2apiCtrl.getSession();
  let html = renderVersionBannerHtml(staleServerVersion);
  if (detailMode) html += renderDetailHtml(agyCtrl.state);
  else if (geminiDetail) html += renderGeminiHtml(geminiCtrl.getSession(), true);
  else {
    if (!sub2apiDetail && canUseLocalAgy()) html += renderOverviewHtml(agyCtrl.state);
    if (session) html += renderSub2ApiHtml(session, { detail: sub2apiDetail });
    if (!sub2apiDetail && isBeszelAdmin()) html += renderGeminiHtml(geminiCtrl.getSession());
  }

  renderHostWithPreservedScroll(host, {
    detailMode: detailMode || sub2apiDetail || geminiDetail,
    html,
    routeChanged,
    activeElement: document.activeElement,
  });
  observePanels?.();
}

function openDetail(view) {
  if (!getAuthToken() || !isOverviewRoute()) return;
  if (view === 'agy' && !canUseLocalAgy()) return;
  if (view === 'gemini' && !isBeszelAdmin()) return;
  history.pushState({ agyView: view }, '', `/${panels[view].hash}`);
  syncMount();
  window.scrollTo?.(0, 0);
}

function closeDetail() {
  if (['agy', 'detail', 'sub2api', 'codex', 'gemini'].includes(history.state?.agyView)) {
    history.back();
    return;
  }
  history.replaceState(null, '', '/');
  syncMount();
  window.scrollTo?.(0, 0);
}

function handleHostClick(e) {
  const link = e.target?.closest?.('a[href]');
  if (link) {
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    for (const [id, p] of Object.entries(panels)) {
      const action = link.dataset.action;
      if (action !== p.open && action !== p.close) continue;
      e.preventDefault();
      if (action === p.open) openDetail(id);
      else closeDetail();
      return;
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
  if (geminiCtrl.handleAction(action, value)) return;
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
      geminiCtrl.fetchUsage();
      if (
        canUseLocalAgy() &&
        !isSub2ApiDetailRoute() && !isGeminiDetailRoute() &&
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
        ((canUseLocalAgy() && agyCtrl.state.currentData) || sub2apiCtrl.getSession()?.data || geminiCtrl.getSession()?.data)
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
  const geminiChanged = geminiCtrl.syncToken(isBeszelAdmin() ? token : null);
  if (authChanged) {
    agyCtrl.clearOnUnauthorized();
  } else if (!isBeszelAdmin() && (agyCtrl.state.currentData || agyCtrl.state.modal.open)) {
    agyCtrl.clearOnUnauthorized();
  }
  if (!token && agyCtrl.state.modal.open) agyCtrl.modal.remove();

  const wrapper = document.querySelector('#app > div[style*="--container"]');
  const agyAllowed = canUseLocalAgy();
  const inDetail = isDetailRoute();
  const inGeminiDetail = isGeminiDetailRoute();
  const inGatewayDetail = inGeminiDetail || isSub2ApiDetailRoute();
  if (!inGeminiDetail) geminiCtrl.leaveDetail();
  const shouldShow = Boolean(wrapper && token && isHomePathname());
  const existing = document.getElementById(HOST_ID);
  const beszelMain = findBeszelMain(wrapper, existing);

  if (beszelMain) {
    if (shouldShow && (inDetail || inGatewayDetail)) beszelMain.setAttribute('data-agy-hidden', 'true');
    else beszelMain.removeAttribute('data-agy-hidden');
  }

  if (shouldShow) {
    ensureStylesheetLink();
    const targetMode = inDetail ? 'detail' : inGeminiDetail ? 'gemini' : inGatewayDetail ? 'sub2api' : 'overview';
    const prevMode = existing?.getAttribute('data-agy-mode');

    if (!existing) {
      const host = document.createElement('div');
      host.id = HOST_ID;
      host.setAttribute('data-agy-mode', targetMode);
      hostEvents?.abort();
      hostEvents = new AbortController();
      const { signal } = hostEvents;
      host.addEventListener('click', handleHostClick, { signal });
      host.addEventListener('change', handleHostChange, { signal });
      host.addEventListener('keydown', handleHostKeydown, { signal });
      attachAccountGestures(host, signal);
      bindControls(host, signal);
      observePanels = watchEntrances(host, signal);
      wrapper.appendChild(host);
      render();
      startTimers();
      if (agyAllowed) {
        if (inDetail) {
          if (!agyCtrl.state.detailsData || Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000) {
            agyCtrl.fetchDetails();
          }
        } else if (!inGatewayDetail && (!agyCtrl.state.currentData || Date.now() - agyCtrl.state.lastFetchMs > 15_000)) {
          agyCtrl.fetchUsage();
        }
      }
    } else {
      if (existing.parentElement !== wrapper) wrapper.appendChild(existing);
      if ((sub2apiChanged || geminiChanged) && prevMode === targetMode) render();
      if (prevMode !== targetMode) {
        existing.setAttribute('data-agy-mode', targetMode);
        render({ routeChanged: true });
        if (agyAllowed) {
          if (inDetail && (!agyCtrl.state.detailsData || Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000)) {
            agyCtrl.fetchDetails();
          } else if (targetMode === 'overview' && (!agyCtrl.state.currentData || Date.now() - agyCtrl.state.lastFetchMs > 15_000)) {
            agyCtrl.fetchUsage({ silent: true });
          }
        }
      } else if ((authChanged || sub2apiChanged) && agyAllowed && !inGatewayDetail) {
        if (inDetail && !agyCtrl.state.detailsData && Date.now() - agyCtrl.state.lastDetailsFetchMs > 15_000) {
          agyCtrl.fetchDetails();
        } else if (!inDetail && !agyCtrl.state.currentData && Date.now() - agyCtrl.state.lastFetchMs > 15_000) {
          agyCtrl.fetchUsage();
        }
      }
    }
    if (!inDetail && document.visibilityState === 'visible') {
      sub2apiCtrl.fetchUsage();
      geminiCtrl.fetchUsage();
    }
  } else {
    hostEvents?.abort();
    hostEvents = null;
    observePanels = null;
    existing?.remove();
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
    if ((!isDetailRoute() && !isSub2ApiDetailRoute() && !isGeminiDetailRoute()) || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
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
      closeDetail();
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && agyCtrl.state.modal.open && !agyCtrl.state.modal.submitting && !agyCtrl.state.modal.creating) {
      if (agyCtrl.state.modal.phase === 'success') agyCtrl.modal.remove({ animate: true });
      else agyCtrl.modal.cancelAndClose();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncMount();
      if (
        canUseLocalAgy() &&
        document.getElementById(HOST_ID) &&
        !isSub2ApiDetailRoute() && !isGeminiDetailRoute() &&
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
