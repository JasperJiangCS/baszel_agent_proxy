import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { agySpawnEnv, config } from '../lib/config.mjs';
import { runAgyCli } from '../lib/agy/agy-cli.mjs';
import {
  areProfileTokensIdentical,
  captureProfileAuthBundle,
  copyProfileAuthCredentials,
  restoreProfileAuthBundle,
} from '../lib/agy/credentials.mjs';
import { createHistoryStore } from '../lib/agy/history.mjs';
import { cleanupLoginSession, getLoginStatus, startLoginSession } from '../lib/agy/oauth.mjs';
import { classifyAgyError, extractAgyErrorMessage } from '../lib/agy/parsers.mjs';
import { createProfileStore, createPrivateLogFile, resolveProfilePaths } from '../lib/agy/profiles.mjs';
import { createPromoteHandler } from '../lib/agy/promote.mjs';
import { AgySnapshotStore } from '../lib/agy/snapshot-store.mjs';
import {
  createWakeupStore,
  isBucketResetPending,
  isPoolDoubleFullUnstarted,
  selectLightestPoolModel,
} from '../lib/agy/wakeup-helpers.mjs';
import { readJsonBody } from '../lib/proxy.mjs';
import { API_TIMEOUT_MS, formatResetTime, isBeszelAdmin } from '../public/api.js';
import { renderModalHtml } from '../public/agy/modal.js';
import { renderAgentsAndStorageSection } from '../public/agy/sections.js';
import {
  getVisibleSwitcherProfiles,
  renderDetailHtml,
  renderOverviewHtml,
  renderProfileSwitcherHtml,
} from '../public/agy/view.js';
import { renderErrorText } from '../public/ui/shared.js';
import { renderHostWithPreservedScroll } from '../public/ui/renderer.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'agy-profiles-errors-'));
// Snapshot rollback and CLI log cleanup must never touch a running proxy.
const originalCacheFile = config.cacheFile;
config.cacheFile = path.join(workDir, 'cache.json');
after(() => {
  cleanupLoginSession();
  config.cacheFile = originalCacheFile;
  rmSync(workDir, { recursive: true, force: true });
});

test('createProfileStore manages CRUD, validation, path safety, and primary protection', () => {
  const profilesDir = path.join(workDir, 'profiles');
  const profilesFile = path.join(workDir, 'profiles.json');
  const primaryHomeDir = path.join(workDir, 'primary-home');
  const store = createProfileStore({ profilesFile, profilesDir, primaryHomeDir, maxProfiles: 3 });

  const initial = store.list();
  assert.equal(initial.length, 2);
  assert.equal(initial[0].id, 'primary');
  assert.equal(initial[0].isPrimary, true);
  assert.equal(initial[1].id, 'account-2');
  assert.equal(initial[1].isPrimary, false);
  assert.ok(existsSync(initial[1].homeDir));
  assert.equal(statSync(profilesFile).mode & 0o777, 0o600);

  assert.throws(() => store.create('   '), /Profile 名称/);
  assert.throws(() => store.create('a'.repeat(25)), /Profile 名称/);
  assert.throws(() => store.create('bad\nname'), /Profile 名称/);

  const p3 = store.create('工作号');
  assert.equal(p3.id, 'account-3');
  assert.equal(p3.label, '工作号');
  assert.equal(statSync(p3.homeDir).mode & 0o777, 0o700);
  assert.throws(() => store.create('超限'), /最多支持 3 个/);

  const renamed = store.rename('account-3', '测试号');
  assert.equal(renamed.label, '测试号');
  assert.equal(store.get('account-3').label, '测试号');

  assert.throws(() => store.remove('primary'), /不可删除/);
  const removed = store.remove('account-3');
  assert.equal(removed.deletedId, 'account-3');
  assert.equal(existsSync(p3.homeDir), false);

  const paths1 = resolveProfilePaths(initial[0]);
  const paths2 = resolveProfilePaths(initial[1]);
  assert.notEqual(paths1.agyDataDir, paths2.agyDataDir);
  const log1 = createPrivateLogFile('usage', paths1.id);
  const log2 = createPrivateLogFile('usage', paths2.id);
  try {
    assert.notEqual(log1, log2);
    assert.ok(log2.includes('/.runtime/usage-account-2-'));
    assert.equal(statSync(log2).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(log2)).mode & 0o777, 0o700);
  } finally {
    rmSync(log1, { force: true });
    rmSync(log2, { force: true });
  }

  assert.equal(config.maxProfiles, 20);
  const store20 = createProfileStore({
    profilesFile: path.join(workDir, 'profiles-20.json'),
    profilesDir: path.join(workDir, 'profiles-20'),
    primaryHomeDir,
  });
  for (let i = 3; i <= 20; i++) {
    const created = store20.create(`账号${i}`);
    assert.equal(created.id, `account-${i}`);
  }
  assert.equal(store20.list().length, 20);
  assert.throws(() => store20.create('第21个'), /最多支持 20 个/);
});

test('agySpawnEnv isolates HOME, XDG dirs, and disables D-Bus keyring', () => {
  const env = agySpawnEnv({ id: 'account-2', isPrimary: false, homeDir: '/tmp/prof-2' });
  assert.equal(env.HOME, '/tmp/prof-2');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'disabled:');
  assert.equal(env.XDG_CONFIG_HOME, '/tmp/prof-2/.config');
  assert.equal(env.XDG_CACHE_HOME, '/tmp/prof-2/.cache');
  assert.equal(env.XDG_DATA_HOME, '/tmp/prof-2/.local/share');
  assert.equal('XDG_RUNTIME_DIR' in env, false);
  assert.equal('DISPLAY' in env, false);
  assert.equal('GNOME_KEYRING_CONTROL' in env, false);

  const legacyEnv = agySpawnEnv({ SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 22' });
  assert.equal(legacyEnv.SSH_CONNECTION, '127.0.0.1 0 127.0.0.1 22');
  assert.equal(legacyEnv.DBUS_SESSION_BUS_ADDRESS, 'disabled:');
});

test('extractAgyErrorMessage and classifyAgyError classify all error kinds cleanly', () => {
  const locMsg =
    'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.';
  const locErr = Object.assign(new Error(`Command failed: /bin/agy -p /usage\nerror: ${locMsg}`), {
    stdout: `error: ${locMsg}\n${JSON.stringify({ status: 'ERROR', error: locMsg })}`,
  });
  assert.equal(extractAgyErrorMessage(locErr), locMsg);
  assert.deepEqual(classifyAgyError(locErr), { kind: 'ineligible_location', message: locMsg });

  const otherEligMsg = 'Eligibility check failed: Workspace accounts require an admin license.';
  const otherEligErr = Object.assign(new Error(`Command failed: /bin/agy\nerror: ${otherEligMsg}`), {
    stdout: JSON.stringify({ status: 'ERROR', error: otherEligMsg }),
  });
  assert.deepEqual(classifyAgyError(otherEligErr), { kind: 'ineligible', message: otherEligMsg });

  const timeoutErr = Object.assign(new Error('Command failed: /bin/agy -p /usage'), {
    killed: true,
    signal: 'SIGTERM',
    stdout: '',
    stderr: '',
  });
  assert.equal(classifyAgyError(timeoutErr).kind, 'timeout');
  assert.match(classifyAgyError(timeoutErr).message, /超时/);

  const enoentErr = Object.assign(new Error('spawn /bin/agy ENOENT'), { code: 'ENOENT' });
  assert.equal(classifyAgyError(enoentErr).kind, 'transient');
  assert.match(classifyAgyError(enoentErr).message, /未找到 agy CLI/);

  const authErr = new Error('Command failed: /bin/agy\nYou are not logged into Antigravity.');
  assert.equal(classifyAgyError(authErr).kind, 'unauthenticated');

  const transientErr = new Error('Command failed: /bin/agy -p /usage\nHTTP 502 Bad Gateway');
  assert.deepEqual(classifyAgyError(transientErr), {
    kind: 'transient',
    message: 'HTTP 502 Bad Gateway',
  });
});

test('historyStore isolates samples by accountEmail and enforces 0600 file mode', () => {
  const histFile = path.join(workDir, 'history.jsonl');
  writeFileSync(histFile, '', { mode: 0o664 });
  chmodSync(histFile, 0o664);

  const historyStore = createHistoryStore(histFile);
  assert.equal(statSync(histFile).mode & 0o777, 0o600);

  const now = Date.now();
  const makeGroups = (g5h, gw) => [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-5h', window: '5h', remaining_fraction: g5h, reset_time: new Date(now + 3600_000).toISOString() },
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: gw, reset_time: new Date(now + 86400_000).toISOString() },
      ],
    },
  ];
  historyStore.record(makeGroups(0.9, 0.8), 'a@example.com', now - 600_000);
  historyStore.record(makeGroups(0.7, 0.75), 'a@example.com', now - 60_000);
  historyStore.record(makeGroups(0.5, 0.5), 'b@example.com', now - 300_000);

  assert.equal(historyStore.getAnalytics(makeGroups(0.7, 0.75), 'a@example.com', now).sampleCount24h, 2);
  assert.equal(historyStore.getAnalytics(makeGroups(0.5, 0.5), 'b@example.com', now).sampleCount24h, 1);
  // Cached per-email analytics must stay isolated across accounts and invalidate on record().
  assert.equal(historyStore.getAnalytics(makeGroups(0.7, 0.75), 'a@example.com', now).sampleCount24h, 2);
  historyStore.record(makeGroups(0.65, 0.7), 'a@example.com', now);
  assert.equal(historyStore.getAnalytics(makeGroups(0.65, 0.7), 'a@example.com', now).sampleCount24h, 3);
  assert.equal(historyStore.getAnalytics(makeGroups(0.5, 0.5), 'b@example.com', now).sampleCount24h, 1);
  assert.equal(statSync(histFile).mode & 0o777, 0o600);
});

test('views render cleanly across ok, stale-error, error, ineligible_location, ineligible, expired, unauthenticated, and modal states', () => {
  const now = Date.now();
  const groups = [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.85, reset_time: new Date(now + 3600_000).toISOString() },
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.42, reset_time: new Date(now + 86400_000).toISOString() },
      ],
    },
  ];

  const profiles = [
    {
      id: 'primary',
      label: '主账号',
      isPrimary: true,
      authenticated: true,
      status: 'stale',
      stale: true,
      lastError: 'HTTP 502 Bad Gateway',
      accountEmail: 'primary@example.com',
      groups,
      availableModels: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
    },
    {
      id: 'account-2',
      label: '副账号',
      isPrimary: false,
      authenticated: false,
      status: 'unauthenticated',
      errorKind: 'expired',
      lastError: '登录凭证已过期或被撤销，请重新授权',
      accountEmail: 'expired@example.com',
      groups: [],
      availableModels: [],
    },
    {
      id: 'account-3',
      label: '副账号1',
      isPrimary: false,
      authenticated: true,
      status: 'ineligible',
      errorKind: 'ineligible_location',
      lastError: 'not currently available in your location.',
      accountEmail: 'loc@example.com',
      groups: [],
      availableModels: [],
    },
    {
      id: 'account-4',
      label: '企业号',
      isPrimary: false,
      authenticated: true,
      status: 'ineligible',
      errorKind: 'ineligible',
      lastError: 'Workspace requires admin license.',
      accountEmail: 'corp@example.com',
      groups: [],
      availableModels: [],
    },
    {
      id: 'account-5',
      label: '异常号',
      isPrimary: false,
      authenticated: true,
      status: 'error',
      lastError: 'agy 请求超时（请检查网络或代理连接）',
      accountEmail: 'err@example.com',
      groups: [],
      availableModels: [],
    },
  ];

  const baseState = {
    profiles,
    maxProfiles: 20,
    selectedProfileId: 'primary',
    currentData: profiles[0],
    detailsData: { profileId: 'primary', usage: profiles[0], history: null, agents: null },
    refreshingProfileIds: new Set(),
    isLoading: false,
    isDetailsLoading: false,
    isSavingSettings: false,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    isMutatingProfile: false,
    noticeText: '',
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'all',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
  };

  // Switcher shows stale sync warning, expired, location-ineligible, non-location ineligible, and error cues
  const switcherHtml = renderProfileSwitcherHtml(baseState);
  assert.match(switcherHtml, /同步异常 · primary/);
  assert.match(switcherHtml, /已过期/);
  assert.match(switcherHtml, /地区受限/);
  assert.match(switcherHtml, /受限/);
  assert.match(switcherHtml, /异常/);

  // The shared panel header and profile bar are separate controls.
  const overviewPrimary = renderOverviewHtml(baseState);
  assert.ok(!overviewPrimary.includes('undefined'));
  assert.match(overviewPrimary, /agy-usage-head[\s\S]+agy-profile-bar/);

  // Expired profile shows preserved email + re-auth button
  const expiredView = renderOverviewHtml({ ...baseState, selectedProfileId: 'account-2', currentData: profiles[1] });
  assert.match(expiredView, /登录已过期/);
  assert.match(expiredView, /expired@example\.com/);
  assert.match(expiredView, /重新登录授权/);

  // Location ineligible shows country form link; non-location ineligible does NOT
  const locView = renderOverviewHtml({ ...baseState, selectedProfileId: 'account-3', currentData: profiles[2] });
  assert.match(locView, /地区受限/);
  assert.match(locView, /policies\.google\.com\/country-association-form/);

  const nonLocView = renderOverviewHtml({ ...baseState, selectedProfileId: 'account-4', currentData: profiles[3] });
  assert.match(nonLocView, /账号受限/);
  assert.doesNotMatch(nonLocView, /policies\.google\.com\/country-association-form/);

  // Error with 0 groups shows full error + retry button
  const errView = renderOverviewHtml({ ...baseState, selectedProfileId: 'account-5', currentData: profiles[4] });
  assert.match(errView, /额度获取失败/);
  assert.match(errView, /agy 请求超时/);
  assert.match(errView, /重试刷新/);

  // Detail view renders cleanly
  const detailHtml = renderDetailHtml(baseState);
  assert.match(detailHtml, /多账号 Profile 管理/);
  assert.ok(!detailHtml.includes('undefined'));

  // Modal relogin & create modes
  const modalCreate = renderModalHtml(
    {
      open: true,
      mode: 'create',
      creating: false,
      newProfileLabel: '新号',
      profileId: 'primary',
      profileLabel: '主账号',
      isPrimary: true,
      currentEmail: 'primary@example.com',
      phase: 'ready',
      error: '',
    },
    'primary@example.com',
    { canAddProfile: true }
  );
  assert.match(modalCreate, /agy-modal-new-profile-input/);
  assert.match(modalCreate, /创建并获取授权链接/);
});

test('isolated OAuth login dry-run emits Google auth URL without touching host token', async () => {
  const hostTokenPath = path.join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const before = existsSync(hostTokenPath) ? statSync(hostTokenPath) : null;

  const dryStore = createProfileStore({
    profilesFile: path.join(workDir, 'dry-profiles.json'),
    profilesDir: path.join(workDir, 'dry-profiles'),
    primaryHomeDir: path.join(workDir, 'dry-primary'),
  });
  const dryProfile = dryStore.create('干跑测试');
  const loginRes = await startLoginSession(dryProfile);
  assert.ok(loginRes.authUrl.startsWith('https://accounts.google.com/o/oauth2/auth?'));
  assert.equal(getLoginStatus(dryProfile.id, null).active, true);
  assert.equal(getLoginStatus('primary', 'primary@example.com').active, false);
  cleanupLoginSession();
  assert.equal(getLoginStatus(dryProfile.id, null).active, false);

  const afterStat = existsSync(hostTokenPath) ? statSync(hostTokenPath) : null;
  if (before && afterStat) {
    assert.equal(afterStat.mtimeMs, before.mtimeMs);
    assert.equal(afterStat.size, before.size);
  }
});

test('getVisibleSwitcherProfiles and Option A UI fold duplicate tabs while preserving Detail management rows', () => {
  const now = Date.now();
  const groups = [
    {
      name: 'Gemini Models',
      buckets: [
        { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: new Date(now + 3600_000).toISOString() },
      ],
    },
  ];
  const profiles = [
    {
      id: 'primary',
      label: '主账号',
      isPrimary: true,
      authenticated: true,
      status: 'ok',
      accountEmail: 'main@example.com',
      groups,
      availableModels: [],
      sharedWithProfileId: null,
      sharedWithProfileLabel: null,
    },
    {
      id: 'account-2',
      label: '副账号',
      isPrimary: false,
      authenticated: true,
      status: 'ok',
      accountEmail: 'b@example.com',
      groups,
      availableModels: [],
      sharedWithProfileId: null,
      sharedWithProfileLabel: null,
    },
    {
      id: 'account-3',
      label: '副账号1',
      isPrimary: false,
      authenticated: true,
      status: 'ok',
      accountEmail: 'main@example.com',
      groups,
      availableModels: [],
      sharedWithProfileId: 'primary',
      sharedWithProfileLabel: '主账号',
    },
    {
      id: 'account-4',
      label: '副号2',
      isPrimary: false,
      authenticated: true,
      status: 'ok',
      accountEmail: 'c@example.com',
      groups,
      availableModels: [],
      sharedWithProfileId: null,
      sharedWithProfileLabel: null,
    },
  ];

  assert.deepEqual(
    getVisibleSwitcherProfiles(profiles).map((p) => p.id),
    ['primary', 'account-2', 'account-4']
  );

  const switcherHtml = renderProfileSwitcherHtml({ profiles, selectedProfileId: 'primary' });
  assert.match(switcherHtml, /is-scrollable/); // Three or more accounts use the mobile rail.
  assert.doesNotMatch(switcherHtml, /data-value="account-3"/);
  assert.match(switcherHtml, /data-value="primary"/);
  assert.match(switcherHtml, /data-value="account-2"/);
  assert.match(switcherHtml, /data-value="account-4"/);

  // If selectedProfileId points to a folded profile, active selection falls back to primary.
  const fallbackSwitcherHtml = renderProfileSwitcherHtml({ profiles, selectedProfileId: 'account-3' });
  assert.match(
    fallbackSwitcherHtml,
    /aria-selected="true"[^>]*data-value="primary"|class="agy-profile-tab is-active"\s+data-action="select-profile"\s+data-value="primary"/
  );

  // Detail View management section keeps all 4 profiles with shared sync badge and actions.
  const detailHtml = renderDetailHtml({
    profiles,
    maxProfiles: 20,
    selectedProfileId: 'primary',
    currentData: profiles[0],
    detailsData: { profileId: 'primary', usage: profiles[0], history: null, agents: null },
    refreshingProfileIds: new Set(),
    isLoading: false,
    isDetailsLoading: false,
    isSavingSettings: false,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    isMutatingProfile: false,
    noticeText: '',
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'all',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
  });
  assert.match(detailHtml, /4 \/ 20/);
  assert.match(detailHtml, /agy-add-profile-btn/);
  assert.match(detailHtml, /与主账号同步/);
  assert.match(detailHtml, /agy-profile-mgr-row[^"]*is-shared/);
  assert.match(detailHtml, /已跳过重复查询并在切换条折叠/);
  assert.match(detailHtml, /data-action="open-switch-for-profile" data-value="account-3"/);
});

test('100%-full unstarted reset detection, lightest model picker, wakeupStore, and wakeup UI render cleanly', () => {
  const fetchedMs = Date.now() - 4 * 60_000;
  const fetchedIso = new Date(fetchedMs).toISOString();

  // Sliding full-window timestamps and missing/epoch reset_time must be classified as pending (unstarted).
  const full5hSliding = {
    id: 'gemini-5h',
    window: '5h',
    remaining_fraction: 1,
    reset_time: new Date(fetchedMs + 5 * 3600_000 - 15_000).toISOString(),
  };
  const fullWeeklySliding = {
    id: 'gemini-weekly',
    window: 'weekly',
    remaining_fraction: 1,
    reset_time: new Date(fetchedMs + 7 * 86400_000 - 20_000).toISOString(),
  };
  const fullEpoch = {
    id: '3p-5h',
    window: '5h',
    remaining_fraction: 1,
    reset_time: '1970-01-01T00:00:00Z',
  };
  const fullMissing = { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 };
  const activeLowDrop = {
    id: 'gemini-5h',
    window: '5h',
    remaining_fraction: 0.998,
    reset_time: new Date(fetchedMs + 5 * 3600_000 - 15_000).toISOString(),
  };

  assert.equal(isBucketResetPending(full5hSliding, fetchedIso), true);
  assert.equal(isBucketResetPending(fullWeeklySliding, fetchedIso), true);
  assert.equal(isBucketResetPending(fullEpoch, fetchedIso), true);
  assert.equal(isBucketResetPending(fullMissing, fetchedIso), true);
  assert.equal(isBucketResetPending(activeLowDrop, fetchedIso), false);

  assert.equal(
    formatResetTime(full5hSliding.reset_time, 100, { timerState: 'pending' }),
    '满额待用 · 尚未开始计时'
  );
  assert.equal(
    formatResetTime(undefined, 100, { timerState: 'pending' }),
    '满额待用 · 尚未开始计时'
  );
  assert.match(
    formatResetTime(activeLowDrop.reset_time, 99.8, { timerState: 'active' }),
    /后重置/
  );

  const models = [
    { id: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  ];
  assert.equal(selectLightestPoolModel('gemini', models).id, 'gemini-4-hydrogen-low');
  assert.equal(selectLightestPoolModel('3p', models).id, 'claude-sonnet-5-5-low');
  assert.throws(() => selectLightestPoolModel('invalid', models), /无效的模型池/);
  assert.throws(
    () => selectLightestPoolModel('3p', [{ id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' }]),
    /无可用的 Claude/
  );

  // Double-full check requires BOTH weekly and 5h to be unstarted.
  assert.equal(
    isPoolDoubleFullUnstarted(
      [{ name: 'Gemini Models', buckets: [fullWeeklySliding, full5hSliding] }],
      'gemini',
      fetchedIso
    ),
    true
  );
  assert.equal(
    isPoolDoubleFullUnstarted(
      [
        {
          name: 'Gemini Models',
          buckets: [
            { ...fullWeeklySliding, remaining_fraction: 0.95 },
            full5hSliding,
          ],
        },
      ],
      'gemini',
      fetchedIso
    ),
    false
  );

  // WakeupStore persists 0600, normalizes emails, enforces cooldowns, and validates config.
  const wakeFile = path.join(workDir, 'wakeup-state.json');
  const wStore = createWakeupStore(wakeFile);
  assert.equal(statSync(wakeFile).mode & 0o777, 0o600);
  assert.deepEqual(wStore.getConfig(), { enabled: true, pools: ['gemini'] });

  assert.throws(() => wStore.updateConfig({ pools: [] }), /至少需启用/);
  assert.throws(() => wStore.updateConfig({ enabled: 'yes' }), /布尔值/);
  assert.deepEqual(wStore.updateConfig({ enabled: true, pools: ['3p', 'gemini'] }), {
    enabled: true,
    pools: ['gemini', '3p'],
  });

  const t0 = Date.now();
  wStore.recordResult('Mixed@Example.com', 'gemini', {
    ok: true,
    trigger: 'auto-weekly',
    modelLabel: 'Gemini 4 Hydrogen (Low)',
    atMs: t0,
  });
  assert.equal(wStore.getAccountStatus('mixed@example.com').gemini.lastStatus, 'ok');
  assert.equal(wStore.canAutoTrigger('mixed@example.com', 'gemini', t0 + 5 * 86400_000), false);
  assert.equal(wStore.canAutoTrigger('mixed@example.com', 'gemini', t0 + 7 * 86400_000), true);

  wStore.recordResult('err@example.com', '3p', {
    ok: false,
    trigger: 'auto-weekly',
    error: 'Upstream timeout',
    atMs: t0,
  });
  assert.equal(wStore.canAutoTrigger('err@example.com', '3p', t0 + 3600_000), false);
  assert.equal(wStore.canAutoTrigger('err@example.com', '3p', t0 + 7 * 3600_000), true);

  // Views render pool wakeup buttons, inline statuses, and Detail auto-weekly switch.
  const prof = {
    id: 'primary',
    label: '主账号',
    isPrimary: true,
    authenticated: true,
    status: 'ok',
    fetchedAt: fetchedIso,
    accountEmail: 'mixed@example.com',
    availableModels: models,
    groups: [
      {
        name: 'Gemini Models',
        poolKey: 'gemini',
        buckets: [
          { ...fullWeeklySliding, timerState: 'pending' },
          { ...full5hSliding, timerState: 'pending' },
        ],
      },
      {
        name: 'Claude and GPT models',
        poolKey: '3p',
        buckets: [
          { ...fullMissing, remaining_fraction: 0.7, timerState: 'unknown' },
          { ...activeLowDrop, timerState: 'active' },
        ],
      },
    ],
    wakeup: {
      gemini: {
        lastStatus: 'ok',
        lastTrigger: 'auto-weekly',
        lastAt: new Date(t0).toISOString(),
        lastModel: 'Gemini 4 Hydrogen (Low)',
      },
      '3p': {
        lastStatus: 'error',
        lastTrigger: 'manual',
        lastAt: new Date(t0).toISOString(),
        lastError: 'Upstream 503',
      },
    },
  };
  const viewState = {
    profiles: [prof],
    maxProfiles: 20,
    selectedProfileId: 'primary',
    currentData: prof,
    detailsData: { profileId: 'primary', usage: prof, history: null, agents: null },
    refreshingProfileIds: new Set(),
    wakingPoolKeys: new Set(),
    wakeupConfig: { enabled: true, pools: ['gemini'] },
    isSavingWakeupConfig: false,
    isLoading: false,
    isDetailsLoading: false,
    isSavingSettings: false,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    isMutatingProfile: false,
    noticeText: '',
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'all',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
  };

  const overviewHtml = renderOverviewHtml(viewState);
  assert.ok(!overviewHtml.includes('undefined'));
  assert.match(overviewHtml, /data-action="wakeup-pool"\s+data-value="gemini"[^>]*>激活计时/);
  assert.match(overviewHtml, /data-action="wakeup-pool"\s+data-value="3p"[^>]*>触发请求/);
  assert.match(overviewHtml, /agy-wakeup-status is-ok/);
  assert.match(overviewHtml, /agy-wakeup-status is-error/);
  assert.match(overviewHtml, /周刷新自动激活 · 成功/);
  assert.match(overviewHtml, /Upstream 503/);

  const detailHtml = renderDetailHtml(viewState);
  assert.ok(!detailHtml.includes('undefined'));
  assert.match(detailHtml, /agy-auto-weekly-toggle/);
  assert.match(detailHtml, /data-action="set-auto-weekly-pools" data-value="gemini"/);
  assert.match(detailHtml, /data-action="set-auto-weekly-pools" data-value="all"/);
});

test('renderDetailHtml renders full-capacity hint at 20/20 and renderHostWithPreservedScroll retains switcher scrollLeft without yanking', () => {
  const fullProfiles = Array.from({ length: 20 }, (_, i) => ({
    id: i === 0 ? 'primary' : `account-${i + 1}`,
    label: i === 0 ? '主账号' : `账号${i + 1}`,
    isPrimary: i === 0,
    authenticated: true,
    status: 'ok',
    accountEmail: `user${i + 1}@example.com`,
    groups: [],
    availableModels: [],
  }));

  const fullDetailHtml = renderDetailHtml({
    profiles: fullProfiles,
    maxProfiles: 20,
    selectedProfileId: 'account-12',
    currentData: fullProfiles[11],
    detailsData: { profileId: 'account-12', usage: fullProfiles[11], history: null, agents: null },
    refreshingProfileIds: new Set(),
    isLoading: false,
    isDetailsLoading: false,
    isSavingSettings: false,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    isMutatingProfile: false,
    noticeText: '',
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'all',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
  });
  assert.match(fullDetailHtml, /20 \/ 20/);
  assert.doesNotMatch(fullDetailHtml, /agy-add-profile-btn/);
  assert.match(fullDetailHtml, /已达当前上限（20 个 Profile）/);

  let horizontalReveals = 0;
  let focusedValues = [];
  let agySwitcher = null;
  let codexSwitcher = null;
  let activeTabEl = null;

  const makeTab = (value) => ({
    dataset: { action: 'select-profile', value },
    getBoundingClientRect: () => ({ left: 480, right: 575 }),
    focus: () => {
      focusedValues.push(value);
    },
  });

  const host = {
    className: '',
    _html: '',
    set innerHTML(val) {
      this._html = val;
      if (val.includes('agy-bar')) {
        activeTabEl = makeTab(val.match(/active:([a-z0-9-]+)/)?.[1] || 'primary');
        agySwitcher = {
          dataset: { rail: 'agy' }, children: [activeTabEl],
          scrollWidth: 700, clientWidth: 300, scrollLeft: 0,
          getBoundingClientRect: () => ({ left: 0, right: 300 }),
          scrollTo: ({ left }) => { assert.ok(left > 0); horizontalReveals++; },
          closest: () => null,
          querySelector: (sel) => (sel === '.agy-profile-tab.is-active' ? activeTabEl : null),
        };
      } else {
        agySwitcher = null;
        activeTabEl = null;
      }
      codexSwitcher = val.includes('codex-bar') ? {
        scrollLeft: 0, scrollWidth: 200, clientWidth: 200, dataset: { rail: 'sub2api' }, children: [],
        querySelector: () => makeTab('sub-account'), closest: () => null,
      } : null;
    },
    get innerHTML() {
      return this._html;
    },
    querySelectorAll(sel) {
      if (sel === '[data-rail]') return [agySwitcher, codexSwitcher].filter(Boolean);
      return activeTabEl ? [activeTabEl] : [];
    },
    contains(el) {
      return el === activeTabEl;
    },
  };

  // Initial mount ensures active off-screen profile tab is scrolled into view.
  renderHostWithPreservedScroll(host, {
    detailMode: false,
    html: '<div class="agy-bar active:account-8"></div><div class="codex-bar"></div>',
  });
  assert.equal(horizontalReveals, 1);

  // User scrolls both switchers; subsequent periodic overview & detail renders preserve scrollLeft without calling scrollIntoView.
  agySwitcher.scrollLeft = 420;
  codexSwitcher.scrollLeft = 180;
  renderHostWithPreservedScroll(host, {
    detailMode: false,
    html: '<div class="agy-bar active:account-8"></div><div class="codex-bar"></div>',
    activeElement: activeTabEl,
  });
  assert.equal(agySwitcher.scrollLeft, 420);
  assert.equal(codexSwitcher.scrollLeft, 180);
  assert.equal(horizontalReveals, 1);
  assert.deepEqual(focusedValues, ['account-8']);

  // Switching to detail view preserves AGY scrollLeft without yanking back to 0.
  renderHostWithPreservedScroll(host, {
    detailMode: true,
    html: '<div class="agy-bar active:account-8"></div>',
  });
  assert.equal(agySwitcher.scrollLeft, 420);
  assert.equal(horizontalReveals, 1);

  // Changing selectedProfileId scrolls newly selected tab into view while keeping prior scroll context.
  renderHostWithPreservedScroll(host, {
    detailMode: true,
    html: '<div class="agy-bar active:account-12"></div>',
  });
  assert.equal(agySwitcher.scrollLeft, 420);
  assert.equal(horizontalReveals, 2);
});

test('runAgyCli prioritizes high-priority interactive tasks ahead of queued background tasks with concurrency 1', async () => {
  const orderLog = path.join(workDir, 'cli-order.txt');
  const activeCount = path.join(workDir, 'cli-active.txt');
  const maxConc = path.join(workDir, 'cli-max.txt');
  writeFileSync(activeCount, '0', 'utf8');
  writeFileSync(maxConc, '0', 'utf8');

  const scriptBin = path.join(workDir, 'mock-priority-agy.mjs');
  writeFileSync(
    scriptBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const active = Number(readFileSync(${JSON.stringify(activeCount)}, 'utf8') || 0) + 1;
writeFileSync(${JSON.stringify(activeCount)}, String(active), 'utf8');
const prevMax = Number(readFileSync(${JSON.stringify(maxConc)}, 'utf8') || 0);
if (active > prevMax) writeFileSync(${JSON.stringify(maxConc)}, String(active), 'utf8');
const tag = process.argv.slice(2).join(',');
appendFileSync(${JSON.stringify(orderLog)}, tag + '\\n');
await new Promise((r) => setTimeout(r, 40));
const dec = Math.max(0, Number(readFileSync(${JSON.stringify(activeCount)}, 'utf8') || 1) - 1);
writeFileSync(${JSON.stringify(activeCount)}, String(dec), 'utf8');
`,
    'utf8'
  );
  chmodSync(scriptBin, 0o755);

  const prevBin = config.agyBin;
  config.agyBin = scriptBin;
  try {
    const t1 = runAgyCli(['n1'], { priority: 'normal' });
    const t2 = runAgyCli(['n2'], { priority: 'normal' });
    const t3 = runAgyCli(['n3'], { priority: 'normal' });
    const t4 = runAgyCli(['h1'], { priority: 'high' });
    await Promise.all([t1, t2, t3, t4]);
  } finally {
    config.agyBin = prevBin;
  }

  const order = statSync(orderLog).size
    ? readFileSync(orderLog, 'utf8').trim().split('\n')
    : [];
  assert.deepEqual(order, ['n1', 'h1', 'n2', 'n3']);
  assert.equal(Number(readFileSync(maxConc, 'utf8')), 1);
});

test('copyProfileAuthCredentials syncs auth files atomically at 0600 without touching conversations or settings', () => {
  const syncRoot = path.join(workDir, 'cred-sync');
  const srcHome = path.join(syncRoot, 'profiles', 'account-2');
  const dstHome = path.join(syncRoot, 'primary-home');
  const srcAgy = path.join(srcHome, '.gemini', 'antigravity-cli');
  const dstAgy = path.join(dstHome, '.gemini', 'antigravity-cli');

  mkdirSync(path.join(srcAgy, 'cache'), { recursive: true });
  mkdirSync(path.join(dstAgy, 'cache'), { recursive: true });
  mkdirSync(path.join(dstAgy, 'conversations'), { recursive: true });

  writeFileSync(path.join(srcAgy, 'antigravity-oauth-token'), 'src-token-payload', 'utf8');
  writeFileSync(path.join(srcAgy, 'cache', 'acp-auth-state.json'), '{"signedIn":true}', 'utf8');
  writeFileSync(path.join(srcAgy, 'cache', 'default_project_id.txt'), 'proj-sub-2', 'utf8');

  writeFileSync(path.join(dstAgy, 'antigravity-oauth-token'), 'old-primary-token', 'utf8');
  writeFileSync(path.join(dstAgy, 'cache', 'acp-auth-state.json'), '{"old":true}', 'utf8');
  writeFileSync(path.join(dstAgy, 'cache', 'default_project_id.txt'), 'proj-old', 'utf8');
  writeFileSync(path.join(dstAgy, 'cache', 'antigravity-keyring-unavailable'), '1', 'utf8');
  writeFileSync(path.join(dstAgy, 'settings.json'), '{"model":"Gemini 4 Neon (High)"}', 'utf8');
  writeFileSync(path.join(dstAgy, 'conversations', 'keep.db'), 'keep-conv-data', 'utf8');

  const srcProfile = { id: 'account-2', isPrimary: false, homeDir: srcHome };
  const dstProfile = { id: 'primary', isPrimary: true, homeDir: dstHome };

  assert.equal(areProfileTokensIdentical(srcProfile, dstProfile), false);
  copyProfileAuthCredentials(srcProfile, dstProfile);

  assert.equal(areProfileTokensIdentical(srcProfile, dstProfile), true);
  assert.equal(readFileSync(path.join(dstAgy, 'antigravity-oauth-token'), 'utf8'), 'src-token-payload');
  assert.equal(statSync(path.join(dstAgy, 'antigravity-oauth-token')).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(dstAgy, 'cache', 'acp-auth-state.json'), 'utf8'), '{"signedIn":true}');
  assert.equal(statSync(path.join(dstAgy, 'cache', 'acp-auth-state.json')).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(dstAgy, 'cache', 'default_project_id.txt'), 'utf8'), 'proj-sub-2');
  assert.equal(statSync(path.join(dstAgy, 'cache', 'default_project_id.txt')).mode & 0o777, 0o600);

  // Conversations, settings, and keyring marker remain untouched on host primary.
  assert.equal(readFileSync(path.join(dstAgy, 'cache', 'antigravity-keyring-unavailable'), 'utf8'), '1');
  assert.equal(readFileSync(path.join(dstAgy, 'settings.json'), 'utf8'), '{"model":"Gemini 4 Neon (High)"}');
  assert.equal(readFileSync(path.join(dstAgy, 'conversations', 'keep.db'), 'utf8'), 'keep-conv-data');

  // If source lacks default_project_id.txt, stale target copy is removed so old project doesn't leak.
  rmSync(path.join(srcAgy, 'cache', 'default_project_id.txt'));
  copyProfileAuthCredentials(srcProfile, dstProfile);
  assert.equal(existsSync(path.join(dstAgy, 'cache', 'default_project_id.txt')), false);

  assert.throws(
    () => copyProfileAuthCredentials({ id: 'account-3', isPrimary: false, homeDir: path.join(syncRoot, 'missing') }, dstProfile),
    /缺少登录凭证/
  );
  // Corrupted profiles.json must throw & back up the original rather than silently overwriting it.
  const testPrimaryHome = path.join(workDir, 'primary-home');
  const corruptFile = path.join(workDir, 'profiles-corrupt.json');
  writeFileSync(corruptFile, '{broken-json', { mode: 0o600 });
  assert.throws(
    () =>
      createProfileStore({
        profilesFile: corruptFile,
        profilesDir: path.join(workDir, 'profiles-corrupt'),
        primaryHomeDir: testPrimaryHome,
      }),
    /已损坏/
  );
  assert.equal(existsSync(corruptFile), false);
  const backups = readFileSync(
    path.join(workDir, readdirSync(workDir).find((n) => n.startsWith('profiles-corrupt.json.corrupt-'))),
    'utf8'
  );
  assert.equal(backups, '{broken-json');

  // Non-primary profile carrying isPrimary:true in JSON is normalized back to false.
  const multiPrimaryFile = path.join(workDir, 'profiles-multipri.json');
  const multiPrimaryDir = path.join(workDir, 'profiles-multipri');
  writeFileSync(
    multiPrimaryFile,
    JSON.stringify({
      version: 1,
      profiles: [
        { id: 'primary', label: '主账号', isPrimary: true },
        { id: 'account-2', label: '伪主号', isPrimary: true },
      ],
    }),
    'utf8'
  );
  mkdirSync(path.join(multiPrimaryDir, 'account-3'), { recursive: true, mode: 0o700 });
  const multiStore = createProfileStore({
    profilesFile: multiPrimaryFile,
    profilesDir: multiPrimaryDir,
    primaryHomeDir: testPrimaryHome,
  });
  assert.equal(multiStore.get('account-2').isPrimary, false);
  // Existing orphan directory account-3 is skipped so new profile does not inherit stale credentials.
  assert.equal(multiStore.create('新号').id, 'account-4');

  // History normalizes email case consistently across record/getWindowSamples/getAnalytics.
  const caseHistFile = path.join(workDir, 'history-case.jsonl');
  const caseHist = createHistoryStore(caseHistFile);
  const nowCase = Date.now();
  const caseGroups = [
    {
      name: 'Gemini Models',
      buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.8, reset_time: new Date(nowCase + 3600_000).toISOString() }],
    },
  ];
  caseHist.record(caseGroups, 'Mixed@Example.com', nowCase - 120_000);
  caseHist.record(caseGroups, 'mixed@example.com', nowCase - 30_000);
  assert.equal(caseHist.getAnalytics(caseGroups, 'MIXED@example.com', nowCase).sampleCount24h, 2);
  assert.equal(caseHist.getWindowSamples('MIXED@example.com', 'gemini-5h', 3600_000, nowCase).length, 2);

  // formatResetTime relies strictly on server timerState without guessing from pct >= 99.9.
  assert.equal(formatResetTime(null, 100, { timerState: 'unknown' }), '重置时间未知');
  assert.equal(formatResetTime(null, 100), '重置时间未知');
});

test('views render promote-to-primary button on eligible sub-profiles and 当前主号 for same-email sub-profile', () => {
  const profiles = [
    {
      id: 'primary',
      label: '主账号',
      isPrimary: true,
      authenticated: true,
      status: 'ok',
      accountEmail: 'main@example.com',
      groups: [],
      availableModels: [],
      sharedWithProfileId: null,
    },
    {
      id: 'account-2',
      label: '工作号',
      isPrimary: false,
      authenticated: true,
      status: 'ok',
      accountEmail: 'work@example.com',
      groups: [],
      availableModels: [],
      sharedWithProfileId: null,
    },
    {
      id: 'account-3',
      label: '主号副本',
      isPrimary: false,
      authenticated: true,
      status: 'ok',
      accountEmail: 'main@example.com',
      groups: [],
      availableModels: [],
      sharedWithProfileId: 'primary',
      sharedWithProfileLabel: '主账号',
    },
    {
      id: 'account-4',
      label: '地区受限号',
      isPrimary: false,
      authenticated: true,
      status: 'ineligible',
      errorKind: 'ineligible_location',
      accountEmail: 'loc@example.com',
      groups: [],
      availableModels: [],
    },
  ];

  const base = {
    profiles,
    maxProfiles: 20,
    refreshingProfileIds: new Set(),
    wakingPoolKeys: new Set(),
    isLoading: false,
    isDetailsLoading: false,
    isSavingSettings: false,
    isCompacting: false,
    compactResult: null,
    addingProfile: false,
    renamingProfileId: null,
    confirmDeleteProfileId: null,
    promotingProfileId: null,
    isMutatingProfile: false,
    noticeText: '',
    chartWindow: '5h',
    chartRange: '24h',
    modelsExpanded: true,
    modelFilter: 'all',
    conversationsExpanded: false,
    expandedModelIds: new Set(),
  };

  // Overview on primary does NOT show #agy-promote-btn.
  const overviewPrimary = renderOverviewHtml({
    ...base,
    selectedProfileId: 'primary',
    currentData: profiles[0],
  });
  assert.doesNotMatch(overviewPrimary, /id="agy-promote-btn"/);

  // Overview on distinct authenticated sub-profile shows #agy-promote-btn.
  const overviewSub = renderOverviewHtml({
    ...base,
    selectedProfileId: 'account-2',
    currentData: profiles[1],
  });
  assert.match(overviewSub, /id="agy-promote-btn"[^>]*data-action="profile-promote" data-value="account-2"/);

  // Overview on ineligible sub-profile omits #agy-promote-btn.
  const overviewInelig = renderOverviewHtml({
    ...base,
    selectedProfileId: 'account-4',
    currentData: profiles[3],
  });
  assert.doesNotMatch(overviewInelig, /id="agy-promote-btn"/);

  // Detail management rows show 设为主号 for account-2 and disabled 当前主号 for account-3.
  const detailSub = renderDetailHtml({
    ...base,
    selectedProfileId: 'account-2',
    currentData: profiles[1],
    detailsData: { profileId: 'account-2', usage: profiles[1], history: null, agents: null },
  });
  assert.match(detailSub, /id="agy-promote-btn"[^>]*data-value="account-2"/);
  assert.match(detailSub, /data-action="profile-promote" data-value="account-2"[^>]*>设为主号/);
  assert.match(detailSub, /disabled title="宿主机主账号当前已在使用此 Google 账号">当前主号/);

  // While any promotion is in flight, switch/refresh/add-profile controls are all disabled.
  const detailBusy = renderDetailHtml({
    ...base,
    selectedProfileId: 'primary',
    currentData: profiles[0],
    detailsData: { profileId: 'primary', usage: profiles[0], history: null, agents: null },
    promotingProfileId: 'account-2',
  });
  assert.match(detailBusy, /id="agy-switch-btn"[^>]*disabled/);
  assert.match(detailBusy, /id="agy-refresh-btn"[^>]*disabled/);
  assert.match(detailBusy, /id="agy-add-profile-btn"[^>]*disabled/);
  assert.match(detailBusy, /data-action="profile-promote" data-value="account-2"[^>]*disabled[^>]*>切换中\.\.\./);
});

test('readJsonBody enforces Content-Length/stream 413, settles cleanly on client abort, and rejects invalid JSON', async () => {
  const { EventEmitter } = await import('node:events');

  // 1. Content-Length pre-check rejects immediately with 413.
  const reqPre = new EventEmitter();
  reqPre.headers = { 'content-length': '2048' };
  await assert.rejects(() => readJsonBody(reqPre, 1024), { statusCode: 413 });

  // 2. Streamed payload exceeding maxBytes rejects with 413.
  const reqStream = new EventEmitter();
  reqStream.headers = {};
  const pStream = readJsonBody(reqStream, 16);
  reqStream.emit('data', Buffer.from('{"a":"12345678901234567890"}'));
  await assert.rejects(() => pStream, { statusCode: 413 });

  // 3. Client disconnect mid-body settles cleanly (never hangs).
  const reqAbort = new EventEmitter();
  reqAbort.headers = {};
  reqAbort.complete = false;
  const pAbort = readJsonBody(reqAbort, 1024);
  reqAbort.emit('data', Buffer.from('{"partial":'));
  reqAbort.emit('close');
  await assert.rejects(() => pAbort, { statusCode: 400 });

  // 4. Invalid JSON returns 400.
  const reqBad = new EventEmitter();
  reqBad.headers = {};
  const pBad = readJsonBody(reqBad, 1024);
  reqBad.emit('data', Buffer.from('{bad-json'));
  reqBad.emit('end');
  await assert.rejects(() => pBad, { statusCode: 400 });
});

test('runAgyCli timeout kills entire detached process group including grandchildren', async () => {
  const pidFile = path.join(workDir, 'grandchild.pid');
  const scriptPath = path.join(workDir, 'hang-with-child.sh');
  writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash
sleep 30 &
echo $! > ${JSON.stringify(pidFile)}
wait
`,
    'utf8'
  );
  chmodSync(scriptPath, 0o755);

  const origBin = config.agyBin;
  config.agyBin = scriptPath;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => runAgyCli([], { profile: { id: 'primary', isPrimary: true, homeDir: workDir }, timeoutMs: 250 }),
      (err) => Boolean(err?.timedOut && classifyAgyError(err).kind === 'timeout')
    );
  } finally {
    config.agyBin = origBin;
  }
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs < 3_000, `Expected process-group timeout kill to settle quickly, took ${elapsedMs}ms`);

  // Wait briefly for SIGTERM to reap the grandchild process in the same process group.
  await new Promise((r) => setTimeout(r, 150));
  const gcPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(gcPid) && gcPid > 0);
  let alive = true;
  try {
    process.kill(gcPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') alive = false;
  }
  assert.equal(alive, false, `Expected grandchild PID ${gcPid} to be terminated by process-group timeout kill`);

  // Also cover parent-exits-immediately while grandchild still holds stdout pipe open (P1-1).
  const orphanPidFile = path.join(workDir, 'orphan-grandchild.pid');
  const orphanScript = path.join(workDir, 'parent-exits-child-holds-stdout.sh');
  writeFileSync(
    orphanScript,
    `#!/usr/bin/env bash
sleep 30 &
echo $! > ${JSON.stringify(orphanPidFile)}
exit 0
`,
    'utf8'
  );
  chmodSync(orphanScript, 0o755);

  config.agyBin = orphanScript;
  const orphanStart = Date.now();
  try {
    await assert.rejects(
      () => runAgyCli([], { profile: { id: 'primary', isPrimary: true, homeDir: workDir }, timeoutMs: 250 }),
      (err) => Boolean(err?.timedOut && classifyAgyError(err).kind === 'timeout')
    );
  } finally {
    config.agyBin = origBin;
  }
  const orphanElapsed = Date.now() - orphanStart;
  assert.ok(orphanElapsed < 3_000, `Expected parent-exited grandchild timeout kill to settle quickly, took ${orphanElapsed}ms`);
  await new Promise((r) => setTimeout(r, 150));
  const orphanPid = Number(readFileSync(orphanPidFile, 'utf8').trim());
  assert.ok(Number.isSafeInteger(orphanPid) && orphanPid > 0);
  let orphanAlive = true;
  try {
    process.kill(orphanPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') orphanAlive = false;
  }
  assert.equal(orphanAlive, false, `Expected orphaned grandchild PID ${orphanPid} to be killed even after parent exited`);
});

test('promoteProfileToPrimary rolls back primary credentials and removes newly created backup on post-copy error', async () => {
  const rbRoot = path.join(workDir, 'promote-rollback');
  const pHome = path.join(rbRoot, 'primary');
  const pDir = path.join(rbRoot, 'profiles');
  const pFile = path.join(rbRoot, 'profiles.json');
  const wakeFile = path.join(rbRoot, 'wakeup.json');
  const histFile = path.join(rbRoot, 'hist.jsonl');

  const pStore = createProfileStore({ profilesFile: pFile, profilesDir: pDir, primaryHomeDir: pHome });
  const primary = pStore.get('primary');
  const sub = pStore.get('account-2');

  const writeCred = (prof, tok) => {
    const dir = path.join(prof.homeDir, '.gemini', 'antigravity-cli');
    mkdirSync(path.join(dir, 'cache'), { recursive: true, mode: 0o700 });
    writeFileSync(path.join(dir, 'antigravity-oauth-token'), tok, { mode: 0o600 });
    writeFileSync(path.join(dir, 'cache', 'default_project_id.txt'), `proj-${tok}`, { mode: 0o600 });
  };
  writeCred(primary, 'ORIG_MAIN');
  writeCred(sub, 'NEW_SUB');

  const histStore = createHistoryStore(histFile);
  const wakeStore = createWakeupStore(wakeFile);
  const snapStore = new AgySnapshotStore({ profileStore: pStore, historyStore: histStore, wakeupStore: wakeStore });
  snapStore.set('primary', snapStore.makeSnapshot(primary, {
    authenticated: true,
    status: 'ok',
    stale: false,
    accountEmail: 'orig@example.com',
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.9 }] }],
  }));
  snapStore.set('account-2', snapStore.makeSnapshot(sub, {
    authenticated: true,
    status: 'ok',
    stale: false,
    accountEmail: 'sub@example.com',
    groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.5 }] }],
  }));

  // Simulate post-copy failure when persisting the promoted snapshot.
  const origSave = snapStore.save.bind(snapStore);
  let failNextSave = true;
  snapStore.save = () => {
    if (failNextSave) {
      failNextSave = false;
      throw new Error('simulated disk full');
    }
    origSave();
  };

  let doneCalled = 0;
  const handler = createPromoteHandler({
    profileStore: pStore,
    store: snapStore,
    inFlight: new Map(),
    lastAttemptAt: new Map(),
    lastCompletedAt: new Map(),
    collectProfileUsage: async () => ({ snapshot: null }),
    resetAndRefreshProfile: async () => ({ snapshot: null }),
    buildPayload: (p) => snapStore.buildProfilePayload(p),
    buildAllProfilesPayload: () => pStore.list().map((p) => snapStore.buildProfilePayload(p)),
    wakeupStore: wakeStore,
    scheduleAutoWeeklyWakeups: () => {},
    onPromoteDone: () => { doneCalled++; },
  });

  await assert.rejects(() => handler.promoteProfileToPrimary('account-2'), /simulated disk full/);
  assert.equal(doneCalled, 1);
  assert.equal(handler.isPromoting(), false);
  // Primary token & project id restored, backup profile removed, snapshot restored.
  assert.equal(readFileSync(path.join(pHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 'ORIG_MAIN');
  assert.equal(readFileSync(path.join(pHome, '.gemini', 'antigravity-cli', 'cache', 'default_project_id.txt'), 'utf8'), 'proj-ORIG_MAIN');
  assert.equal(pStore.list().length, 2);
  assert.equal(snapStore.get('primary').accountEmail, 'orig@example.com');

  // Helper smoke check: captureProfileAuthBundle + restoreProfileAuthBundle round-trip.
  const bundle = captureProfileAuthBundle(primary);
  writeCred(primary, 'TEMP');
  restoreProfileAuthBundle(primary, bundle);
  assert.equal(readFileSync(path.join(pHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'), 'ORIG_MAIN');
});

test('non-admin role helper, forbidden AGY views, agents error banner, and generic focus preservation work cleanly', () => {
  const prevStorage = globalThis.localStorage;
  const mem = new Map();
  globalThis.localStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const makeJwt = (exp) => `hdr.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`;

  try {
    mem.set('pocketbase_auth', JSON.stringify({ token: makeJwt(futureExp), record: { role: 'user' } }));
    assert.equal(isBeszelAdmin(), false);

    mem.set('pocketbase_auth', JSON.stringify({ token: makeJwt(futureExp), record: { role: 'admin' } }));
    assert.equal(isBeszelAdmin(), true);

    mem.set('pocketbase_auth', JSON.stringify({ token: makeJwt(1000), record: { role: 'admin' } }));
    assert.equal(isBeszelAdmin(), false);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }

  // Forbidden state renders empty instead of a broken card.
  assert.equal(renderOverviewHtml({ forbidden: true, currentData: { lastError: 'Forbidden' } }), '');
  assert.equal(renderDetailHtml({ forbidden: true, currentData: { lastError: 'Forbidden' } }), '');

  // Error placeholder without explicit isPrimary keeps primary badge logic (no fake "隔离 Profile").
  const errOverview = renderOverviewHtml({
    selectedProfileId: 'primary',
    profiles: [],
    refreshingProfileIds: new Set(),
    wakingPoolKeys: new Set(),
    isLoading: false,
    currentData: { groups: [], availableModels: [], lastError: 'network down' },
  });
  assert.doesNotMatch(errOverview, /隔离 Profile/);

  // Agents error banner renders clearly when CLI/DB read failed.
  const agHtml = renderAgentsAndStorageSection(
    {
      isDetailsLoading: false,
      isCompacting: false,
      conversationsExpanded: false,
      detailsData: {
        agents: {
          summary: { state: 'idle', runningCount: 0, processCount: 0, conversationCount: 0, totalSizeBytes: 0 },
          processes: [],
          storage: null,
          conversations: [],
          error: '读取会话列表失败：agy 请求超时',
        },
      },
    },
    { id: 'primary', isPrimary: true, status: 'ok', authenticated: true }
  );
  assert.match(agHtml, /读取会话列表失败：agy 请求超时/);

  // Generic focus preservation restores focus on any [data-action] control inside host.
  let focused = false;
  const mockBtn = { dataset: { action: 'toggle-g1', value: undefined }, focus: () => { focused = true; } };
  const mockHost = {
    className: '',
    innerHTML: '',
    contains(el) { return !this.innerHTML && el === mockBtn; },
    querySelector: () => null,
    querySelectorAll: sel => sel === '[data-action]' ? [mockBtn] : [],
  };
  renderHostWithPreservedScroll(mockHost, { html: '<button data-action="toggle-g1"></button>', activeElement: mockBtn });
  assert.equal(focused, true);

  // Active <input> value, focus, and cursor selection survive background poll re-renders (P2-5).
  let inputFocused = false;
  let selectionArgs = null;
  const prevInput = {
    id: 'agy-add-profile-input',
    tagName: 'INPUT',
    value: '正在输入的新号',
    selectionStart: 3,
    selectionEnd: 5,
    dataset: {},
  };
  const nextInput = {
    id: 'agy-add-profile-input',
    tagName: 'INPUT',
    value: '',
    focus: () => { inputFocused = true; },
    setSelectionRange: (s, e) => { selectionArgs = [s, e]; },
  };
  const inputHost = {
    className: '',
    innerHTML: '',
    contains(el) { return !this.innerHTML && el === prevInput; },
    querySelector: () => null,
    querySelectorAll: (sel) => (sel.includes('input') ? [nextInput] : []),
  };
  renderHostWithPreservedScroll(inputHost, { html: '<input id="agy-add-profile-input" />', activeElement: prevInput });
  assert.equal(inputFocused, true);
  assert.equal(nextInput.value, '正在输入的新号');
  assert.deepEqual(selectionArgs, [3, 5]);

  // Frontend API_TIMEOUT_MS contract: long mutation budgets exceed backend worst-case durations and stay <= server requestTimeout (180s).
  assert.ok(API_TIMEOUT_MS.sub2apiWrite >= 60_000);
  assert.ok(API_TIMEOUT_MS.agyRefresh >= 75_000);
  assert.ok(API_TIMEOUT_MS.agyCompact >= 90_000);
  assert.ok(API_TIMEOUT_MS.agyAuthSubmit >= 105_000);
  assert.ok(API_TIMEOUT_MS.agyWakeup >= 125_000);
  assert.ok(Math.max(...Object.values(API_TIMEOUT_MS)) <= 180_000);

  // Normalized profiles.json is NOT rewritten redundantly on reload.
  const noRewriteFile = path.join(workDir, 'no-rewrite-profiles.json');
  const noRewriteDir = path.join(workDir, 'no-rewrite-dir');
  createProfileStore({ profilesFile: noRewriteFile, profilesDir: noRewriteDir, primaryHomeDir: workDir });
  const beforeMtime = statSync(noRewriteFile).mtimeMs;
  createProfileStore({ profilesFile: noRewriteFile, profilesDir: noRewriteDir, primaryHomeDir: workDir });
  assert.equal(statSync(noRewriteFile).mtimeMs, beforeMtime);

  // renderErrorText strips trailing CJK/closing punctuation from URLs.
  const errHtml = renderErrorText('请打开 (https://accounts.google.com/verify)，完成验证。');
  assert.match(errHtml, /href="https:\/\/accounts\.google\.com\/verify"/);
  assert.match(errHtml, /\)\uff0c完成验证\u3002|\)，完成验证。/);

  // renderModalHtml disables OAuth link/copy when sessionClosed and disables regen while submitting.
  const closedModal = renderModalHtml(
    { phase: 'ready', mode: 'relogin', profileLabel: '主账号', authUrl: null, sessionClosed: true, submitting: true },
    null
  );
  assert.doesNotMatch(closedModal, /href="#"/);
  assert.match(closedModal, /id="agy-open-oauth-link"[^>]*disabled/);
  assert.match(closedModal, /id="agy-copy-oauth-btn"[^>]*disabled/);
  assert.match(closedModal, /id="agy-modal-regen-btn"[^>]*disabled/);

  // Corrupt wakeup-state.json backs up original and fails closed (enabled: false).
  const corruptWakeFile = path.join(workDir, 'corrupt-wakeup.json');
  writeFileSync(corruptWakeFile, '{broken-wakeup', { mode: 0o600 });
  const corruptWakeStore = createWakeupStore(corruptWakeFile);
  assert.equal(corruptWakeStore.getConfig().enabled, false);
  const wakeBackups = readdirSync(workDir).filter((n) => n.startsWith('corrupt-wakeup.json.corrupt-'));
  assert.equal(wakeBackups.length, 1);

  // History ignores backward clock jumps and deducts stale elapsed time / caps stale ETA.
  const monoHistFile = path.join(workDir, 'mono-hist.jsonl');
  const monoHist = createHistoryStore(monoHistFile);
  const baseT = Date.now();
  const makeG = (frac) => [
    {
      name: 'Gemini Models',
      buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: frac, reset_time: new Date(baseT + 4 * 3600_000).toISOString() }],
    },
  ];
  monoHist.record(makeG(0.9), 'mono@example.com', baseT - 30 * 60_000);
  monoHist.record(makeG(0.8), 'mono@example.com', baseT - 40 * 60_000); // Backward jump -> ignored
  monoHist.record(makeG(0.8), 'mono@example.com', baseT);
  assert.equal(monoHist.count(), 2);
  // Fresh analytics computes ETA, while very stale timestamp (>2*pollInterval) returns null ETA.
  assert.ok(monoHist.getAnalytics(makeG(0.8), 'mono@example.com', baseT + 60_000).buckets['gemini-5h'].etaMinutes !== null);
  assert.equal(
    monoHist.getAnalytics(makeG(0.8), 'mono@example.com', baseT + 3 * config.pollIntervalMs).buckets['gemini-5h'].etaMinutes,
    null
  );
});

test('widget.js mounts Antigravity, Sub2API and Gemini cards cleanly without MutationObserver self-abort loop', async () => {
  const saved = {
    localStorage: globalThis.localStorage,
    window: globalThis.window,
    history: globalThis.history,
    document: globalThis.document,
    MutationObserver: globalThis.MutationObserver,
    fetch: globalThis.fetch,
  };

  const observers = [];
  const store = new Map();
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = `hdr.${Buffer.from(JSON.stringify({ exp, id: 'u1' })).toString('base64url')}.sig`;
  store.set('pocketbase_auth', JSON.stringify({ token: jwt, record: { id: 'u1', role: 'admin' } }));

  const hostMap = new Map();
  const makeEl = (tag) => {
    let htmlVal = '';
    const el = {
      tagName: tag.toUpperCase(),
      attrs: {},
      children: [],
      setAttribute(k, v) { this.attrs[k] = v; if (k === 'id') hostMap.set(v, this); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      contains: (node) => node === el,
      appendChild(child) {
        this.children.push(child);
        child.parentElement = this;
        for (const cb of observers) cb([{ target: this, addedNodes: [child], removedNodes: [] }]);
      },
      remove() {
        if (this.id) hostMap.delete(this.id);
        for (const cb of observers) cb([{ target: this.parentElement, addedNodes: [], removedNodes: [this] }]);
      },
      set id(v) { this._id = v; hostMap.set(v, this); },
      get id() { return this._id; },
      set innerHTML(v) {
        htmlVal = v;
        for (const cb of observers) cb([{ target: this, addedNodes: [], removedNodes: [] }]);
      },
      get innerHTML() { return htmlVal; },
    };
    return el;
  };

  const wrapper = makeEl('div');
  const appEl = makeEl('div');
  appEl.id = 'app';
  appEl.children.push(wrapper);

  const fetchCounts = { agy: 0, sub2api: 0, gemini: 0, aborted: 0 };

  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = {
    location: { pathname: '/', hash: '', origin: 'http://127.0.0.1:8090' },
    addEventListener() {},
    scrollTo() {},
  };
  globalThis.history = { pushState() {}, replaceState() {}, back() {}, state: null };
  globalThis.document = {
    readyState: 'complete',
    visibilityState: 'visible',
    activeElement: null,
    head: makeEl('head'),
    body: makeEl('body'),
    addEventListener() {},
    getElementById: (id) => hostMap.get(id) || null,
    querySelector: (sel) => (sel.includes('--container') ? wrapper : null),
    createElement: makeEl,
  };
  globalThis.MutationObserver = class {
    constructor(cb) { this._cb = cb; }
    observe() { observers.push(this._cb); }
  };
  globalThis.fetch = async (url, opts = {}) => {
    const isAgy = String(url).includes('/_agy/usage');
    const isSub = String(url).includes('/_agy/sub2api/usage');
    if (String(url).includes('/_agy/gemini/usage')) {
      fetchCounts.gemini++;
      return Response.json({ ready: 1, accounts: [{ id: 'acc_x', label: 'Mobile', status: 'ready', rows: [], models: [] }] });
    }
    if (isAgy) fetchCounts.agy++;
    if (isSub) fetchCounts.sub2api++;
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 40);
      opts.signal?.addEventListener?.('abort', () => {
        clearTimeout(t);
        fetchCounts.aborted++;
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      });
    });
    if (isAgy) {
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          id: 'primary',
          label: '主账号',
          isPrimary: true,
          authenticated: true,
          status: 'ok',
          groups: [{ name: 'Gemini Models', poolKey: 'gemini', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, timerState: 'pending' }] }],
          profiles: [{ id: 'primary', label: '主账号', isPrimary: true, authenticated: true, status: 'ok', groups: [] }],
          availableModels: [],
          wakeupConfig: { enabled: true, pools: ['gemini'] },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        accounts: [{ id: '1', name: 'Codex1', platform: 'openai', platformDisplayName: 'OpenAI', effectiveStatus: { code: 'available', text: '可调度', tone: 'pro', dot: 'ok' } }],
        groups: [{ key: 'group:1', name: 'OpenAI', platform: 'openai', count: 1 }],
        activeAccountId: '1',
        activePlatform: 'openai',
        quotaLayout: 'flat',
        supportsWakeup: true,
        windows: [{ id: '5h', label: '5 小时额度', usedPercent: 10, timerState: 'active', resetAt: new Date(Date.now() + 3600_000).toISOString() }],
      }),
    };
  };

  try {
    await import(`../public/widget.js?loopTest=${Date.now()}`);
    await new Promise((r) => setTimeout(r, 140));
    const host = hostMap.get('agy-usage-host');
    assert.ok(host, 'Expected #agy-usage-host to mount');
    assert.equal(fetchCounts.agy, 1, 'AGY usage fetch must run once without self-aborting');
    assert.equal(fetchCounts.sub2api, 1, 'Sub2API usage fetch must run once');
    assert.equal(fetchCounts.gemini, 1, 'Gemini fetch must run once');
    assert.match(host.innerHTML, /aria-label="Gemini App2API 额度"/);
    assert.equal(fetchCounts.aborted, 0, 'Zero fetches should be self-aborted on initial mount');
    assert.match(host.innerHTML, /aria-label="Antigravity Overview"/);
    assert.match(host.innerHTML, /aria-label="Sub2API 额度"/);
    // Clean up module timers by simulating logout so Node test runner exits cleanly.
    store.delete('pocketbase_auth');
    for (const cb of observers) cb([{ target: appEl, addedNodes: [makeEl('div')], removedNodes: [] }]);
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
});
