import { readSelection } from '../ui/selection.js';
import { isBeszelAdmin } from '../api.js';

export const SUB2API_POLL_MS = 60_000;
export const SUB2API_ACCOUNT_STORAGE_KEY = 'agy_selected_codex_account';
export const SUB2API_GROUP_STORAGE_KEY = 'agy_selected_sub2api_group';

export function sub2apiUsagePath({ accountId, detail, force } = {}) {
  const path = force ? '/_agy/sub2api/refresh' : '/_agy/sub2api/usage';
  const query = new URLSearchParams();
  if (accountId) query.set('account', accountId);
  if (detail) query.set('detail', '1');
  const search = query.toString();
  return search ? `${path}?${search}` : path;
}

export function filterAccountsByGroup(accounts, groupKey) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!groupKey || groupKey === 'all') return list;
  return list.filter((account) => {
    const groups = Array.isArray(account.groups) ? account.groups : [];
    if (groups.length > 0) return groups.some((g) => g.key === groupKey);
    return `platform:${account.platform}` === groupKey;
  });
}

export function resolveSub2ApiSelection(
  session,
  accountId,
  { detail = false, now = Date.now(), maxAgeMs = SUB2API_POLL_MS } = {}
) {
  const cached = session?.cache?.get(accountId) || null;
  const latest = session.accounts?.find(a => a.id === accountId)?.weeklyFetchedAt;
  const sampledAt = cached?.weeklyFetchedAt || cached?.data?.fetchedAt;
  const newerSample = latest && (!sampledAt || Date.parse(latest) > Date.parse(sampledAt));
  const cacheUsable = Boolean(cached && !newerSample && (!detail || cached.detail));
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

export function pendingWakeup(session) {
  return session?.wakeups?.get(session.accountId);
}

export function createSub2ApiSession(token, authStorageKey = 'pocketbase_auth') {
  if (!token) return null;
  return {
    token,
    accountId: readSelection(SUB2API_ACCOUNT_STORAGE_KEY),
    groupKey: readSelection(SUB2API_GROUP_STORAGE_KEY, 'all'),
    admin: isBeszelAdmin(authStorageKey),
    accounts: null,
    groups: [],
    data: null,
    error: null,
    loading: false,
    saving: false,
    pendingWeekly: null,
    // Shared across selections but never across authentication changes.
    lifetime: new AbortController(),
    gateway: null,
    wakeups: new Map(),
    lastFetchMs: 0,
    lastFetchDetail: false,
    metric: 'requests',
    selectedDay: null,
    modelsOpen: false,
    resetExpectedCredits: null,
    confirmResetAck: null,
    cache: new Map(),
  };
}
