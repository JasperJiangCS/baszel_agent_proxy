import { bindControls } from '../ui/controls.js';
import { captureControls, transitionControls } from '../ui/control-motion.js';
import { motionEnabled } from '../ui/motion.js';
import { API_TIMEOUT_MS, apiRequest, formatTtlText, getAuthToken } from '../api.js';
import { renderModalHtml } from './modal.js';

const MODAL_ID = 'agy-auth-modal';

/**
 * Encapsulates the OAuth login/switch/create modal lifecycle and RAII timer/DOM cleanup.
 */
export function createAuthModalController({
  state,
  getProfileById,
  syncProfilesFromResponse,
  setSelectedProfileId,
  getSelectedProfileData,
  ensureStylesheetLink,
  makeUnauthorizedHandler,
  isDetailRoute,
  fetchUsage,
  fetchDetails,
  render,
  showNotice,
}) {
  let savedBodyOverflow = null;
  let events = null;
  let opener = null;

  function stopTimers() {
    if (state.modal.ttlTimer) {
      clearInterval(state.modal.ttlTimer);
      state.modal.ttlTimer = null;
    }
    if (state.modal.copiedTimer) {
      clearTimeout(state.modal.copiedTimer);
      state.modal.copiedTimer = null;
    }
  }

  function remove({ animate = false } = {}) {
    stopTimers();
    events?.abort();
    events = null;
    const modal = document.getElementById(MODAL_ID);
    if (animate && modal?.animate && !modal.inert && motionEnabled(modal)) {
      modal.inert = true;
      const input = modal.querySelector('#agy-auth-code-input');
      if (input) input.value = '';
      modal.querySelector('#agy-open-oauth-link')?.removeAttribute('href');
      modal.firstElementChild?.animate([{ transform: 'none' }, { transform: 'translateY(38%)' }],
        { duration: 205, easing: 'ease-in' });
      const closing = modal.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 205, easing: 'ease-in' });
      const done = () => modal.remove();
      closing.finished.then(done, done);
    } else modal?.remove();
    opener?.focus?.({ preventScroll: true });
    opener = null;
    if (savedBodyOverflow !== null && document.body?.style) {
      document.body.style.overflow = savedBodyOverflow;
      savedBodyOverflow = null;
    }
    state.modal.open = false;
    state.modal.authUrl = null;
    state.modal.sessionId = null;
    state.modal.mode = 'relogin';
    state.modal.creating = false;
    state.modal.newProfileLabel = '';
    state.modal.submitting = false;
  }

  function updateTtlNode() {
    if (state.modal.submitting) return;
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

  function ensureElement() {
    let modal = document.getElementById(MODAL_ID);
    if (modal?.inert) {
      modal.remove();
      modal = null;
    }
    if (!modal) {
      modal = document.createElement('div');
      modal.id = MODAL_ID;
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-label', '登录或切换 Antigravity 账号');
      opener = document.activeElement;
      events?.abort();
      events = new AbortController();
      const { signal } = events;
      modal.addEventListener('click', handleClick, { signal });
      modal.addEventListener('keydown', handleKeydown, { signal });
      bindControls(modal, signal);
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
      remove();
      return;
    }
    ensureStylesheetLink();
    const modal = ensureElement();
    const prevInput = document.getElementById('agy-auth-code-input');
    const savedInputVal = prevInput ? prevInput.value : '';
    const prevNewProfileInput = document.getElementById('agy-modal-new-profile-input');
    const savedNewProfileVal = prevNewProfileInput
      ? prevNewProfileInput.value
      : state.modal.newProfileLabel || '';
    if (state.modal.mode === 'create') state.modal.newProfileLabel = savedNewProfileVal;

    const prior = captureControls(modal);
    const first = !modal.firstElementChild;
    const activeId = modal.contains(document.activeElement) ? document.activeElement.id : '';
    const scrollTop = modal.firstElementChild?.scrollTop ?? 0;
    const template = document.createElement('template');
    template.innerHTML = renderModalHtml(state.modal, state.modal.currentEmail, {
      canAddProfile: state.profiles.length < (state.maxProfiles || 20),
    });
    // Keep the sheet itself mounted when the OAuth request completes early.
    const nextBox = template.content.firstElementChild;
    if (first) modal.append(nextBox);
    else modal.firstElementChild.replaceChildren(...nextBox.childNodes);

    transitionControls(modal, prior);
    if (first && motionEnabled(modal)) {
      modal.firstElementChild.animate?.([{ transform: 'translateY(65%)', opacity: 0.3 },
        { transform: 'none', opacity: 1 }], { duration: 355, easing: 'cubic-bezier(.18,.8,.23,1)' });
    }
    if (modal.firstElementChild) modal.firstElementChild.scrollTop = scrollTop;
    const focus = activeId && document.getElementById(activeId);
    if (focus) focus.focus({ preventScroll: true });
    else if (first) modal.querySelector('.agy-modal-close')?.focus({ preventScroll: true });
    const inputEl = document.getElementById('agy-auth-code-input');
    if (inputEl && savedInputVal && !state.modal.sessionClosed) inputEl.value = savedInputVal;
    const newProfileEl = document.getElementById('agy-modal-new-profile-input');
    if (newProfileEl && savedNewProfileVal) newProfileEl.value = savedNewProfileVal;

    stopTimers();
    if (
      state.modal.mode !== 'create' &&
      state.modal.phase === 'ready' &&
      state.modal.expiresAt &&
      !state.modal.sessionClosed &&
      !state.modal.submitting
    ) {
      state.modal.ttlTimer = setInterval(updateTtlNode, 1000);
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
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.value = url;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      } finally {
        ta?.remove();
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
    if (state.modal.submitting || state.modal.creating) return;
    if (!getAuthToken()) {
      remove();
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
        timeoutMs: API_TIMEOUT_MS.agyAuthStart,
      });
      if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) return;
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
      if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) return;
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
      const status = await apiRequest(`/_agy/auth/status?profile=${encodeURIComponent(profileId)}`, {
        onUnauthorized: makeUnauthorizedHandler(),
      });
      if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) return;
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

    if (!state.modal.open || state.modal.mode !== 'relogin' || state.modal.profileId !== profileId) return;
    await startFreshLoginSession(profileId);
  }

  async function switchMode(mode) {
    if (!mode || mode === state.modal.mode || state.modal.submitting || state.modal.creating) return;
    if (mode === 'create') {
      stopTimers();
      state.modal.mode = 'create';
      state.modal.error = '';
      state.modal.newProfileLabel = '';
      state.modal.sessionId = null;
      state.modal.authUrl = null;
      state.modal.expiresAt = null;
      state.modal.sessionClosed = false;
      renderModal();
      document.getElementById('agy-modal-new-profile-input')?.focus();
      if (getAuthToken()) apiRequest('/_agy/auth/cancel', { method: 'POST' }).catch(() => {});
      return;
    }
    if (mode === 'relogin') await openSwitchModal(state.modal.profileId);
  }

  async function createAndLogin() {
    if (state.modal.creating || state.modal.submitting) return;
    if (!getAuthToken()) {
      remove();
      return;
    }
    const input = document.getElementById('agy-modal-new-profile-input');
    const label = String(input?.value || state.modal.newProfileLabel || '').trim();
    if (!label) {
      state.modal.error = '请输入新 Profile 名称';
      renderModal();
      document.getElementById('agy-modal-new-profile-input')?.focus();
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
        if (isDetailRoute()) fetchDetails({ silent: true });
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
      remove();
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
        timeoutMs: API_TIMEOUT_MS.agyAuthSubmit,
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
        if (isDetailRoute()) fetchDetails({ silent: true, fresh: false });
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
        if (isDetailRoute()) fetchDetails({ silent: true, fresh: true });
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

  async function cancelAndClose() {
    const hasToken = Boolean(getAuthToken());
    remove({ animate: hasToken });
    if (!hasToken) return;
    try {
      await apiRequest('/_agy/auth/cancel', { method: 'POST' });
    } catch {
      // Best-effort backend cleanup.
    }
  }

  function handleClick(e) {
    const modal = document.getElementById(MODAL_ID);
    if (e.target === modal && !state.modal.submitting && !state.modal.creating) {
      cancelAndClose();
      return;
    }
    const el = e.target?.closest?.('[data-action]');
    if (!el || el.disabled) return;
    switch (el.getAttribute('data-action')) {
      case 'modal-close':
        if (!state.modal.submitting && !state.modal.creating) remove({ animate: true });
        break;
      case 'modal-cancel':
        if (!state.modal.submitting && !state.modal.creating) cancelAndClose();
        break;
      case 'modal-mode':
        switchMode(el.getAttribute('data-value'));
        break;
      case 'modal-create-and-login':
        createAndLogin();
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

  function handleKeydown(e) {
    if (e.key === 'Tab') {
      const focusable = Array.from(e.currentTarget.querySelectorAll('button:enabled, a[href], input:enabled'));
      const first = focusable[0];
      const last = focusable.at(-1);
      if (!first || e.target === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
      return;
    }
    if (
      e.key === 'Enter' &&
      e.target?.id === 'agy-modal-new-profile-input' &&
      !state.modal.creating &&
      !state.modal.submitting
    ) {
      e.preventDefault();
      createAndLogin();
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

  return {
    openSwitchModal,
    remove,
    cancelAndClose,
    updateTtlNode,
  };
}
