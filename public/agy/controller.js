import { readSelection, saveSelection } from '../ui/selection.js';
import { API_TIMEOUT_MS, apiRequest, getAuthToken } from '../api.js';
import { createAuthModalController } from './modal-controller.js';
import { getVisibleSwitcherProfiles } from './view.js';

const SELECTED_PROFILE_STORAGE_KEY = 'agy_selected_profile_id';

/**
 * Encapsulates local Antigravity state, abort-safe polling, promotion, wakeup,
 * settings, profile CRUD, and OAuth modal coordination.
 */
export function createAgyController({
  isDetailRoute,
  ensureStylesheetLink,
  render,
  showNotice,
  onUnauthorized,
  onForbidden,
}) {
  const state = {
    forbidden: false,
    profiles: [],
    maxProfiles: 20,
    selectedProfileId: readSelection(SELECTED_PROFILE_STORAGE_KEY, 'primary'),
    currentData: null,
    detailsData: null,
    isLoading: true,
    isDetailsLoading: false,
    refreshingProfileIds: new Set(),
    wakingPoolKeys: new Set(),
    wakeupConfig: { enabled: true, pools: ['gemini'] },
    pendingWakeup: null,
    pendingSettings: null,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    promotingProfileId: null,
    isMutatingProfile: false,
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'available',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
    lastFetchMs: 0,
    lastDetailsFetchMs: 0,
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

  // Pending settings are presentation only. A session change must not let a
  // late response populate the next user's controls or clear their busy flag.
  let writes = new AbortController();
  function resetSettingWrites() {
    writes.abort();
    writes = new AbortController();
    state.pendingSettings = null;
    state.pendingWakeup = null;
  }

  let usageReqSeq = 0;
  let detailsReqSeq = 0;
  let usageAbortCtrl = null;
  let detailsAbortCtrl = null;
  let usageInFlightProfileId = null;
  let detailsInFlightProfileId = null;

  const getProfileById = (profileId) => state.profiles.find((p) => p && p.id === profileId) || null;
  const isProfileBusy = () => Boolean(state.isMutatingProfile || state.promotingProfileId);

  function abortInFlightReads() {
    usageAbortCtrl?.abort();
    usageAbortCtrl = null;
    usageInFlightProfileId = null;
    detailsAbortCtrl?.abort();
    detailsAbortCtrl = null;
    detailsInFlightProfileId = null;
  }

  function handleForbidden() {
    resetSettingWrites();
    abortInFlightReads();
    state.forbidden = true;
    state.isLoading = false;
    state.isDetailsLoading = false;
    state.profiles = [];
    state.currentData = null;
    state.detailsData = null;
    modal.remove();
    onForbidden?.();
    render();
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
      saveSelection(SELECTED_PROFILE_STORAGE_KEY, profileId);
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
        saveSelection(SELECTED_PROFILE_STORAGE_KEY, resolvedId);
      }
      return found;
    }
    return state.currentData;
  }

  function makeUnauthorizedHandler() {
    const authToken = getAuthToken();
    return () => onUnauthorized(authToken);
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
    if (redirected) setSelectedProfileId(resolvedId);
    state.currentData = getSelectedProfileData();
    return { redirected, targetLabel: state.currentData?.label || null };
  }

  async function runMutation({ guard = () => false, setBusy, errorPrefix, noticeDuration = 4500, run, onFinally, signal }) {
    if (guard() || !getAuthToken() || state.forbidden) return;
    setBusy(true);
    render();
    let failedErr = null;
    try {
      await run();
    } catch (err) {
      failedErr = err;
    } finally {
      if (!signal?.aborted) setBusy(false);
      onFinally?.();
    }
    if (!failedErr || signal?.aborted) return;
    if (failedErr?.statusCode === 403) {
      handleForbidden();
      return;
    }
    if (!failedErr?.isAuthError) {
      showNotice(`${errorPrefix}：${failedErr?.message || failedErr}`, noticeDuration, 'error');
    } else {
      render();
    }
  }

  async function fetchUsage({ silent = false } = {}) {
    if (!getAuthToken() || state.forbidden) return;
    const reqProfileId = state.selectedProfileId || 'primary';
    if (usageInFlightProfileId === reqProfileId) return;
    const seq = ++usageReqSeq;
    usageAbortCtrl?.abort();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    usageAbortCtrl = ctrl;
    usageInFlightProfileId = reqProfileId;

    if (!silent && !state.currentData) {
      state.isLoading = true;
      render();
    }
    try {
      const data = await apiRequest(`/_agy/usage?profile=${encodeURIComponent(reqProfileId)}`, {
        onUnauthorized: makeUnauthorizedHandler(),
        signal: ctrl?.signal,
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
      if (seq !== usageReqSeq || err?.name === 'AbortError') return;
      if (err?.statusCode === 403) {
        handleForbidden();
        return;
      }
      if (reqProfileId !== 'primary' && (err?.statusCode === 404 || /未找到 Profile/i.test(String(err?.message || '')))) {
        state.selectedProfileId = 'primary';
        saveSelection(SELECTED_PROFILE_STORAGE_KEY, 'primary');
        usageInFlightProfileId = null;
        return fetchUsage({ silent });
      }
      state.isLoading = false;
      if (err?.isAuthError) return;
      if (!state.currentData) {
        state.currentData = {
          id: reqProfileId,
          isPrimary: reqProfileId === 'primary',
          groups: [],
          availableModels: [],
          lastError: String(err?.message || err),
        };
      }
      render();
    } finally {
      if (usageAbortCtrl === ctrl) {
        usageAbortCtrl = null;
        usageInFlightProfileId = null;
      }
    }
  }

  async function fetchDetails({ silent = false, fresh = false } = {}) {
    if (!getAuthToken() || state.forbidden) return;
    const reqProfileId = state.selectedProfileId || 'primary';
    if (detailsInFlightProfileId === reqProfileId && !fresh) return;
    const seq = ++detailsReqSeq;
    detailsAbortCtrl?.abort();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    detailsAbortCtrl = ctrl;
    detailsInFlightProfileId = reqProfileId;

    if (!silent) {
      state.isDetailsLoading = true;
      render();
    }
    try {
      const url = `/_agy/details?profile=${encodeURIComponent(reqProfileId)}${fresh ? '&fresh=1' : ''}`;
      const payload = await apiRequest(url, {
        onUnauthorized: makeUnauthorizedHandler(),
        signal: ctrl?.signal,
      });
      if (seq !== detailsReqSeq) return;
      const syncRes = syncProfilesFromResponse(payload);
      if (syncRes.redirected && state.selectedProfileId !== reqProfileId) {
        detailsInFlightProfileId = null;
        return fetchDetails({ silent, fresh });
      }
      if (reqProfileId !== state.selectedProfileId) return;
      state.detailsData = payload;
      if (payload?.usage) state.currentData = getSelectedProfileData() || payload.usage;
      state.isLoading = false;
      state.isDetailsLoading = false;
      state.lastFetchMs = Date.now();
      state.lastDetailsFetchMs = Date.now();
      render();
    } catch (err) {
      if (seq !== detailsReqSeq || err?.name === 'AbortError') return;
      if (err?.statusCode === 403) {
        handleForbidden();
        return;
      }
      if (reqProfileId !== 'primary' && (err?.statusCode === 404 || /未找到 Profile/i.test(String(err?.message || '')))) {
        state.selectedProfileId = 'primary';
        saveSelection(SELECTED_PROFILE_STORAGE_KEY, 'primary');
        detailsInFlightProfileId = null;
        return fetchDetails({ silent, fresh });
      }
      if (reqProfileId !== state.selectedProfileId) return;
      state.isDetailsLoading = false;
      state.isLoading = false;
      if (err?.isAuthError) return;
      if (!silent) showNotice(`加载详情失败：${err?.message || err}`, 4000, 'error');
      else render();
    } finally {
      if (detailsAbortCtrl === ctrl) {
        detailsAbortCtrl = null;
        detailsInFlightProfileId = null;
      }
    }
  }

  const modal = createAuthModalController({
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
  });

  function clearOnUnauthorized() {
    resetSettingWrites();
    usageReqSeq++;
    detailsReqSeq++;
    abortInFlightReads();
    state.forbidden = false;
    state.profiles = [];
    state.currentData = null;
    state.detailsData = null;
    state.refreshingProfileIds.clear();
    state.wakingPoolKeys.clear();
    state.promotingProfileId = null;
    modal.remove();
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
      if (!target.agentSummary || Date.now() - state.lastFetchMs > 30_000) fetchUsage({ silent: true });
    }
  }

  async function handleManualRefresh() {
    const reqProfileId = state.selectedProfileId || 'primary';
    await runMutation({
      guard: () => state.refreshingProfileIds.has(reqProfileId),
      setBusy: (busy) => {
        if (busy) {
          state.refreshingProfileIds.add(reqProfileId);
          usageReqSeq++;
          detailsReqSeq++;
          abortInFlightReads();
        } else {
          state.refreshingProfileIds.delete(reqProfileId);
        }
      },
      errorPrefix: '刷新失败',
      noticeDuration: 4000,
      run: async () => {
        const data = await apiRequest('/_agy/refresh', {
          method: 'POST',
          body: { profileId: reqProfileId },
          onUnauthorized: makeUnauthorizedHandler(),
          timeoutMs: API_TIMEOUT_MS.agyRefresh,
        });
        state.refreshingProfileIds.delete(reqProfileId);
        const { redirected, targetLabel } = syncProfilesFromResponse(data);
        if (reqProfileId === state.selectedProfileId) {
          state.currentData = getSelectedProfileData() || data;
          if (state.detailsData) state.detailsData = { ...state.detailsData, usage: state.currentData };
        }
        state.isLoading = false;
        state.lastFetchMs = Date.now();

        if (isDetailRoute() && !(data.cooldownRemainingSec > 0) && (reqProfileId === state.selectedProfileId || redirected)) {
          await fetchDetails({ silent: true, fresh: true });
        }
        const refreshed = redirected ? getSelectedProfileData() : getProfileById(reqProfileId) || data;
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
      },
    });
  }

  async function updateSettingsPatch(patch) {
    const { signal } = writes;
    const reqProfileId = state.selectedProfileId || 'primary';
    await runMutation({
      signal, guard: () => state.pendingSettings,
      setBusy: busy => { state.pendingSettings = busy ? { ...patch, profileId: reqProfileId } : null; },
      errorPrefix: '保存设置失败',
      run: async () => {
        const data = await apiRequest('/_agy/settings', {
          method: 'POST', signal,
          body: { ...patch, profileId: reqProfileId },
          onUnauthorized: makeUnauthorizedHandler(),
        });
        if (signal.aborted) return;
        if (typeof data?.useG1Credits !== 'boolean' || !data.activeModel) throw new Error('未能确认账号设置');
        syncProfilesFromResponse(data);
        if (reqProfileId === state.selectedProfileId) {
          if (state.currentData) {
            state.currentData = { ...state.currentData, activeModel: data.activeModel, useG1Credits: data.useG1Credits };
          }
          if (state.detailsData?.usage) {
            state.detailsData = {
              ...state.detailsData,
              usage: { ...state.detailsData.usage, activeModel: data.activeModel, useG1Credits: data.useG1Credits },
            };
          }
        }
        state.pendingSettings = null;
        showNotice(
          patch.model !== undefined
            ? `默认模型已切换为 ${data.activeModel}（新开会话生效）`
            : `AI Credits 超额兜底已${data.useG1Credits ? '开启' : '关闭'}`,
          4000,
          'success'
        );
      },
    });
  }

  async function handleWakeupPool(pool) {
    if (!pool) return;
    const reqProfileId = state.selectedProfileId || 'primary';
    const wakeKey = `${reqProfileId}:${pool}`;
    await runMutation({
      guard: () => state.wakingPoolKeys.has(wakeKey),
      setBusy: (busy) => {
        if (busy) {
          state.wakingPoolKeys.add(wakeKey);
          usageReqSeq++;
          detailsReqSeq++;
          abortInFlightReads();
        } else {
          state.wakingPoolKeys.delete(wakeKey);
        }
      },
      errorPrefix: '触发请求失败',
      run: async () => {
        const data = await apiRequest('/_agy/wakeup', {
          method: 'POST',
          body: { profileId: reqProfileId, pool },
          onUnauthorized: makeUnauthorizedHandler(),
          timeoutMs: API_TIMEOUT_MS.agyWakeup,
        });
        state.wakingPoolKeys.delete(wakeKey);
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

        const label = getProfileById(state.selectedProfileId)?.label || getProfileById(reqProfileId)?.label || '当前账号';
        const poolName = pool === '3p' ? 'Claude & GPT' : 'Gemini';
        if (data?.cooldownRemainingSec > 0) {
          showNotice(`刚刚触发过 ${poolName}，请 ${data.cooldownRemainingSec} 秒后再试`, 3000, 'info');
        } else if (data?.succeeded) {
          showNotice(`「${label}」${poolName} 请求成功，已同步重置时间`, 4000, 'success');
        } else {
          showNotice(`「${label}」${poolName} 请求失败：${data?.error || '请稍后重试'}`, 5000, 'error');
        }
      },
    });
  }

  async function updateWakeupConfigPatch(patch) {
    const { signal } = writes;
    await runMutation({
      signal, guard: () => state.pendingWakeup,
      setBusy: busy => { state.pendingWakeup = busy ? patch : null; },
      errorPrefix: '保存自动激活设置失败',
      run: async () => {
        const data = await apiRequest('/_agy/wakeup/config', {
          method: 'POST', signal,
          body: patch,
          onUnauthorized: makeUnauthorizedHandler(),
        });
        if (signal.aborted) return;
        if (typeof data?.wakeupConfig?.enabled !== 'boolean') throw new Error('未能确认自动激活状态');
        state.wakeupConfig = {
          enabled: data.wakeupConfig.enabled,
          pools: Array.isArray(data.wakeupConfig.pools) ? [...data.wakeupConfig.pools] : ['gemini'],
        };
        state.pendingWakeup = null;
        showNotice(
          patch.enabled !== undefined
            ? `周额度自动激活已${state.wakeupConfig.enabled ? '开启' : '关闭'}`
            : `自动激活范围已更新为${state.wakeupConfig.pools.includes('3p') ? '全部模型池' : '仅 Gemini'}`,
          3500,
          'success'
        );
      },
    });
  }

  async function handleCompact(dryRun) {
    if (state.isCompacting || !getAuthToken() || state.forbidden) return;
    const reqProfileId = state.selectedProfileId || 'primary';
    state.isCompacting = true;
    render();
    try {
      const data = await apiRequest('/_agy/conversations/compact', {
        method: 'POST',
        body: { profileId: reqProfileId, dryRun: Boolean(dryRun) },
        onUnauthorized: makeUnauthorizedHandler(),
        timeoutMs: API_TIMEOUT_MS.agyCompact,
      });
      if (reqProfileId !== state.selectedProfileId) return;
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
    } catch (err) {
      if (err?.statusCode === 403) {
        handleForbidden();
        return;
      }
      if (!err?.isAuthError && reqProfileId === state.selectedProfileId) {
        state.compactResult = { dryRun: Boolean(dryRun), error: err?.message || String(err) };
      }
    } finally {
      state.isCompacting = false;
      render();
    }
  }

  async function handleAddProfile() {
    const label = String(document.getElementById('agy-add-profile-input')?.value || '').trim();
    if (!label) {
      showNotice('请输入新 Profile 名称', 3000, 'error');
      return;
    }
    await runMutation({
      guard: isProfileBusy,
      setBusy: (busy) => { state.isMutatingProfile = busy; },
      errorPrefix: '创建失败',
      noticeDuration: 4000,
      run: async () => {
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
        if (isDetailRoute()) fetchDetails({ silent: false });
      },
    });
  }

  async function handleRenameProfile(profileId) {
    if (!profileId) return;
    const label = String(document.getElementById(`agy-rename-input-${profileId}`)?.value || '').trim();
    if (!label) {
      showNotice('Profile 名称不能为空', 3000, 'error');
      return;
    }
    await runMutation({
      guard: isProfileBusy,
      setBusy: (busy) => { state.isMutatingProfile = busy; },
      errorPrefix: '重命名失败',
      noticeDuration: 4000,
      run: async () => {
        const data = await apiRequest('/_agy/profiles', {
          method: 'PATCH',
          body: { profileId, label },
          onUnauthorized: makeUnauthorizedHandler(),
        });
        state.isMutatingProfile = false;
        state.renamingProfileId = null;
        syncProfilesFromResponse(data);
        if (state.detailsData?.usage?.id === profileId) {
          state.detailsData = {
            ...state.detailsData,
            usage: { ...state.detailsData.usage, label: data?.profile?.label || label },
          };
        }
        showNotice(`已重命名为「${data?.profile?.label || label}」`, 3000, 'success');
      },
    });
  }

  async function handleDeleteProfile(profileId) {
    if (!profileId) return;
    await runMutation({
      guard: isProfileBusy,
      setBusy: (busy) => { state.isMutatingProfile = busy; },
      errorPrefix: '删除失败',
      noticeDuration: 4000,
      onFinally: () => {
        state.confirmDeleteProfileId = null;
        state.refreshingProfileIds.delete(profileId);
      },
      run: async () => {
        const data = await apiRequest('/_agy/profiles', {
          method: 'DELETE',
          body: { profileId },
          onUnauthorized: makeUnauthorizedHandler(),
        });
        state.isMutatingProfile = false;
        state.confirmDeleteProfileId = null;
        state.refreshingProfileIds.delete(profileId);
        const wasSelected = state.selectedProfileId === profileId;
        if (wasSelected) setSelectedProfileId('primary');
        syncProfilesFromResponse(data);
        showNotice('已删除隔离 Profile 及其凭证目录', 3500, 'success');
        if (wasSelected && isDetailRoute()) fetchDetails({ silent: false });
      },
    });
  }

  async function handlePromoteProfile(profileId) {
    if (!profileId) return;
    const target = getProfileById(profileId);
    if (!target || target.isPrimary) return;
    await runMutation({
      guard: isProfileBusy,
      setBusy: (busy) => {
        state.promotingProfileId = busy ? profileId : null;
        if (busy) {
          state.renamingProfileId = null;
          state.confirmDeleteProfileId = null;
          state.addingProfile = false;
          usageReqSeq++;
          detailsReqSeq++;
          abortInFlightReads();
        }
      },
      errorPrefix: '切换主号失败',
      noticeDuration: 5000,
      run: async () => {
        const data = await apiRequest('/_agy/profiles/promote', {
          method: 'POST',
          body: { profileId },
          onUnauthorized: makeUnauthorizedHandler(),
          timeoutMs: API_TIMEOUT_MS.agyPromote,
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
          await fetchDetails({ silent: true, fresh: false });
        }
        const sourceLabel = data?.sourceProfileLabel || target.label || profileId;
        const backupNote = data?.backupProfile?.label ? `（原主号已自动备份至「${data.backupProfile.label}」）` : '';
        const modeNote = data?.refreshMode === 'cached' ? '（已复用缓存秒切）' : '';
        const usageStatus = data?.usage?.status;
        if (usageStatus === 'error' || (usageStatus === 'stale' && data?.usage?.lastError)) {
          showNotice(`已写入「${sourceLabel}」凭证${backupNote}，但主号刷新失败：${data.usage.lastError || '采集异常'}`, 5500, 'error');
        } else if (usageStatus === 'ineligible') {
          showNotice(`已写入「${sourceLabel}」凭证${backupNote}，但该账号当前受限：${data.usage.lastError || '暂不可用'}`, 5500, 'error');
        } else if (usageStatus === 'unauthenticated' && data?.usage?.errorKind === 'expired') {
          showNotice(`已写入「${sourceLabel}」凭证${backupNote}，但凭证已过期，请重新授权`, 5500, 'error');
        } else {
          showNotice(`已将「${sourceLabel}」设为主号${backupNote}${modeNote}，新开 agy / Orca 对话立即生效`, 5000, 'success');
        }
      },
    });
  }

  function handleAction(action, value, el) {
    switch (action) {
      case 'select-profile':
        selectProfile(value);
        return true;
      case 'open-switch':
        modal.openSwitchModal(state.selectedProfileId);
        return true;
      case 'open-switch-for-profile':
        modal.openSwitchModal(value);
        return true;
      case 'refresh':
        handleManualRefresh();
        return true;
      case 'set-chart-window':
        if (value && value !== state.chartWindow) {
          state.chartWindow = value;
          render();
        }
        return true;
      case 'set-chart-range':
        if (value && value !== state.chartRange) {
          state.chartRange = value;
          render();
        }
        return true;
      case 'toggle-g1':
        updateSettingsPatch({ useG1Credits: !(state.detailsData?.usage ?? state.currentData)?.useG1Credits });
        return true;
      case 'wakeup-pool':
        if (value) handleWakeupPool(value);
        return true;
      case 'toggle-auto-weekly-wakeup':
        updateWakeupConfigPatch({ enabled: !state.wakeupConfig?.enabled });
        return true;
      case 'set-auto-weekly-pools':
        if (value === 'all' || value === 'gemini') {
          const nextPools = value === 'all' ? ['gemini', '3p'] : ['gemini'];
          const curPools = Array.isArray(state.wakeupConfig?.pools) ? state.wakeupConfig.pools : ['gemini'];
          const isSame = curPools.length === nextPools.length && curPools.includes('3p') === nextPools.includes('3p');
          if (!isSame) updateWakeupConfigPatch({ pools: nextPools });
        }
        return true;
      case 'toggle-models-expand':
        state.modelsExpanded = !state.modelsExpanded;
        render();
        return true;
      case 'set-model-filter':
        if (value && value !== state.modelFilter) {
          state.modelFilter = value;
          render();
        }
        return true;
      case 'set-model': {
        const activeLower = String(state.currentData?.activeModel || '').trim().toLowerCase();
        if (value && value.trim().toLowerCase() !== activeLower) updateSettingsPatch({ model: value });
        return true;
      }
      case 'toggle-model-detail':
        if (value) {
          if (state.expandedModelIds.has(value)) state.expandedModelIds.delete(value);
          else state.expandedModelIds.add(value);
          render();
        }
        return true;
      case 'compact':
        handleCompact(el?.getAttribute?.('data-dry-run') === 'true');
        return true;
      case 'toggle-convs':
        state.conversationsExpanded = !state.conversationsExpanded;
        render();
        return true;
      case 'profile-add-open':
        state.addingProfile = true;
        state.renamingProfileId = null;
        state.confirmDeleteProfileId = null;
        render();
        document.getElementById('agy-add-profile-input')?.focus();
        return true;
      case 'profile-add-cancel':
        state.addingProfile = false;
        render();
        return true;
      case 'profile-add-submit':
        handleAddProfile();
        return true;
      case 'profile-rename-open': {
        state.renamingProfileId = value || null;
        state.addingProfile = false;
        state.confirmDeleteProfileId = null;
        render();
        const inp = document.getElementById(`agy-rename-input-${value}`);
        inp?.focus();
        inp?.select?.();
        return true;
      }
      case 'profile-rename-cancel':
        state.renamingProfileId = null;
        render();
        return true;
      case 'profile-rename-submit':
        handleRenameProfile(value);
        return true;
      case 'profile-delete-ask':
        state.confirmDeleteProfileId = value || null;
        state.renamingProfileId = null;
        state.addingProfile = false;
        render();
        return true;
      case 'profile-delete-cancel':
        state.confirmDeleteProfileId = null;
        render();
        return true;
      case 'profile-delete-confirm':
        handleDeleteProfile(value);
        return true;
      case 'profile-promote':
        if (value) handlePromoteProfile(value);
        return true;
      default:
        return false;
    }
  }

  return {
    state,
    modal,
    fetchUsage,
    fetchDetails,
    updateSettingsPatch,
    handleAddProfile,
    handleRenameProfile,
    handleAction,
    clearOnUnauthorized,
  };
}
