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

  // Both views consume the same profile snapshot. Only the newest read may
  // publish it, regardless of which route started the previous request.
  let read = null;
  let writes = new AbortController();
  const getProfileById = (profileId) => state.profiles.find((p) => p && p.id === profileId) || null;
  const isProfileBusy = () => Boolean(state.isMutatingProfile || state.promotingProfileId);

  function abortInFlightReads() {
    read?.controller.abort();
    read = null;
    state.isLoading = false;
    state.isDetailsLoading = false;
  }

  function resetSession() {
    abortInFlightReads();
    writes.abort();
    writes = new AbortController();
    state.pendingSettings = state.pendingWakeup = state.promotingProfileId = null;
    state.isCompacting = state.isMutatingProfile = state.addingProfile = false;
    state.renamingProfileId = state.confirmDeleteProfileId = null;
    state.refreshingProfileIds.clear();
    state.wakingPoolKeys.clear();
    state.profiles = [];
    state.currentData = null;
    state.lastFetchMs = 0;
    resetProfileViewState();
    modal.remove();
  }

  function handleForbidden() {
    resetSession();
    state.forbidden = true;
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
      abortInFlightReads();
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
    const { signal } = writes;
    return () => { if (!signal.aborted) onUnauthorized(authToken); };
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

  async function write(path, options) {
    const { signal } = writes;
    const data = await apiRequest(path, { ...options, signal, onUnauthorized: makeUnauthorizedHandler() });
    // A response may already be decoding when the session ends.
    signal.throwIfAborted();
    return data;
  }

  async function runMutation({ guard = () => false, setBusy, errorPrefix, noticeDuration = 4500, run, onFinally }) {
    const { signal } = writes;
    if (guard() || !getAuthToken() || state.forbidden) return;
    setBusy(true);
    render();
    let failedErr = null;
    try {
      await run();
    } catch (err) {
      failedErr = err;
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        onFinally?.();
      }
    }
    if (!failedErr || signal.aborted) return;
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

  function fetchUsage(options) { return fetchSnapshot(false, options); }
  function fetchDetails(options) { return fetchSnapshot(true, options); }

  async function fetchSnapshot(detail, { silent = false, fresh = false } = {}) {
    if (!getAuthToken() || state.forbidden) return;
    const id = state.selectedProfileId || 'primary';
    if (!fresh && read?.id === id && read.detail === detail) return;
    abortInFlightReads();
    const controller = new AbortController();
    read = { id, detail, controller };
    const { signal } = controller;
    if (!silent && (detail || !state.currentData)) {
      state.isDetailsLoading = detail;
      state.isLoading = !detail;
      render();
    }
    try {
      const path = detail ? 'details' : 'usage';
      const url = `/_agy/${path}?profile=${encodeURIComponent(id)}${detail && fresh ? '&fresh=1' : ''}`;
      const payload = await apiRequest(url, { signal, onUnauthorized: makeUnauthorizedHandler() });
      if (signal.aborted || id !== state.selectedProfileId) return;
      if (!Array.isArray(payload?.profiles) || !payload.profiles.length) throw new Error('账号快照不完整');
      const { redirected } = syncProfilesFromResponse(payload);
      if (detail && redirected) return fetchDetails({ silent, fresh });
      if (detail) {
        // Keep only detail-only fields. The rail, card and charts must all
        // use currentData even on a cached return from the overview.
        state.detailsData = { history: payload.history, agents: payload.agents };
        state.lastDetailsFetchMs = Date.now();
      }
      state.lastFetchMs = Date.now();
      state.isLoading = state.isDetailsLoading = false;
      render();
    } catch (err) {
      if (signal.aborted || err?.isAuthError) return;
      if (err?.statusCode === 403) return handleForbidden();
      if (id !== 'primary' && (err?.statusCode === 404 || /未找到 Profile/i.test(String(err?.message || '')))) {
        setSelectedProfileId('primary');
        state.currentData = getProfileById('primary');
        return fetchSnapshot(detail, { silent, fresh });
      }
      state.isLoading = state.isDetailsLoading = false;
      if (!state.currentData) {
        state.currentData = { id, isPrimary: id === 'primary', groups: [], availableModels: [],
          lastError: String(err?.message || err) };
      }
      if (detail && !silent) showNotice(`加载详情失败：${err?.message || err}`, 4000, 'error');
      else render();
    } finally {
      if (read?.controller === controller) read = null;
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
    resetSession();
    state.forbidden = false;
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
          abortInFlightReads();
        } else {
          state.refreshingProfileIds.delete(reqProfileId);
        }
      },
      errorPrefix: '刷新失败',
      noticeDuration: 4000,
      run: async () => {
        const { signal } = writes;
        const data = await write('/_agy/refresh', {
          method: 'POST',
          body: { profileId: reqProfileId },
          timeoutMs: API_TIMEOUT_MS.agyRefresh,
        });
        const { redirected, targetLabel } = syncProfilesFromResponse(data);
        if (reqProfileId === state.selectedProfileId) {
          state.currentData = getSelectedProfileData() || data;
        }
        state.isLoading = false;
        state.lastFetchMs = Date.now();

        if (isDetailRoute() && !(data.cooldownRemainingSec > 0) && (reqProfileId === state.selectedProfileId || redirected)) {
          render();
          await fetchDetails({ silent: true, fresh: true });
          if (signal.aborted) return;
        }
        state.refreshingProfileIds.delete(reqProfileId);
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
    const reqProfileId = state.selectedProfileId || 'primary';
    await runMutation({
      guard: () => state.pendingSettings,
      setBusy: busy => { state.pendingSettings = busy ? { ...patch, profileId: reqProfileId } : null; },
      errorPrefix: '保存设置失败',
      run: async () => {
        const data = await write('/_agy/settings', {
          method: 'POST',
          body: { ...patch, profileId: reqProfileId },
        });
        if (typeof data?.useG1Credits !== 'boolean' || !data.activeModel) throw new Error('未能确认账号设置');
        syncProfilesFromResponse(data);
        if (reqProfileId === state.selectedProfileId && state.currentData) {
          state.currentData = { ...state.currentData, activeModel: data.activeModel, useG1Credits: data.useG1Credits };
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
          abortInFlightReads();
        } else {
          state.wakingPoolKeys.delete(wakeKey);
        }
      },
      errorPrefix: '触发请求失败',
      run: async () => {
        const { signal } = writes;
        const data = await write('/_agy/wakeup', {
          method: 'POST',
          body: { profileId: reqProfileId, pool },
          timeoutMs: API_TIMEOUT_MS.agyWakeup,
        });
        const { redirected } = syncProfilesFromResponse(data);
        if (data?.usage && (reqProfileId === state.selectedProfileId || redirected)) {
          state.currentData = getSelectedProfileData() || data.usage;
        }
        state.isLoading = false;
        state.lastFetchMs = Date.now();
        if (isDetailRoute() && data?.succeeded && (reqProfileId === state.selectedProfileId || redirected)) {
          render();
          await fetchDetails({ silent: true, fresh: true });
          if (signal.aborted) return;
        }

        state.wakingPoolKeys.delete(wakeKey);
        const label = getProfileById(reqProfileId)?.label || '当前账号';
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
    await runMutation({
      guard: () => state.pendingWakeup,
      setBusy: busy => { state.pendingWakeup = busy ? patch : null; },
      errorPrefix: '保存自动激活设置失败',
      run: async () => {
        const data = await write('/_agy/wakeup/config', {
          method: 'POST',
          body: patch,
        });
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
    const { signal } = writes;
    state.isCompacting = true;
    render();
    try {
      const data = await write('/_agy/conversations/compact', {
        method: 'POST',
        body: { profileId: reqProfileId, dryRun: Boolean(dryRun) },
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
      if (signal.aborted) return;
      if (err?.statusCode === 403) {
        handleForbidden();
        return;
      }
      if (!err?.isAuthError && reqProfileId === state.selectedProfileId) {
        state.compactResult = { dryRun: Boolean(dryRun), error: err?.message || String(err) };
      }
    } finally {
      if (!signal.aborted) {
        state.isCompacting = false;
        render();
      }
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
        const data = await write('/_agy/profiles', {
          method: 'POST',
          body: { label },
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
        const data = await write('/_agy/profiles', {
          method: 'PATCH',
          body: { profileId, label },
        });
        state.isMutatingProfile = false;
        state.renamingProfileId = null;
        syncProfilesFromResponse(data);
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
        const data = await write('/_agy/profiles', {
          method: 'DELETE',
          body: { profileId },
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
          abortInFlightReads();
        }
      },
      errorPrefix: '切换主号失败',
      noticeDuration: 5000,
      run: async () => {
        const { signal } = writes;
        const data = await write('/_agy/profiles/promote', {
          method: 'POST',
          body: { profileId },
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
          if (signal.aborted) return;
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
        updateSettingsPatch({ useG1Credits: !state.currentData?.useG1Credits });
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
