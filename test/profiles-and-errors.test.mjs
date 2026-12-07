import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { agySpawnEnv } from '../lib/config.mjs';
import { classifyAgyError, extractAgyErrorMessage } from '../lib/agy-cli.mjs';
import { createHistoryStore } from '../lib/history.mjs';
import { cleanupLoginSession, getLoginStatus, startLoginSession } from '../lib/oauth.mjs';
import { createProfileStore, resolveProfilePaths } from '../lib/profiles.mjs';
import {
  createWakeupStore,
  isBucketResetPending,
  isPoolDoubleFullUnstarted,
  selectLightestPoolModel,
} from '../lib/wakeup.mjs';
import {
  formatResetTime,
  isBucketResetPending as isFrontendBucketResetPending,
} from '../public/api.js';
import {
  getVisibleSwitcherProfiles,
  renderDetailHtml,
  renderModalHtml,
  renderOverviewHtml,
  renderProfileSwitcherHtml,
} from '../public/views.js';

const workDir = mkdtempSync(path.join(tmpdir(), 'agy-profiles-errors-'));
after(() => {
  cleanupLoginSession();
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
  assert.notEqual(paths1.logFiles.usage, paths2.logFiles.usage);
  assert.ok(paths2.logFiles.usage.startsWith('/tmp/beszel-agy-usage-account-2'));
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
    maxProfiles: 6,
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

  // Profile bar must remain outside .agy-overview-clickable
  const overviewPrimary = renderOverviewHtml(baseState);
  assert.ok(!overviewPrimary.includes('undefined'));
  assert.ok(overviewPrimary.indexOf('agy-overview-clickable') < overviewPrimary.indexOf('agy-profile-bar'));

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
  assert.doesNotMatch(switcherHtml, /is-scrollable/);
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
    maxProfiles: 6,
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
  assert.match(detailHtml, /4 \/ 6/);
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

  for (const fn of [isBucketResetPending, isFrontendBucketResetPending]) {
    assert.equal(fn(full5hSliding, fetchedIso), true);
    assert.equal(fn(fullWeeklySliding, fetchedIso), true);
    assert.equal(fn(fullEpoch, fetchedIso), true);
    assert.equal(fn(fullMissing, fetchedIso), true);
    assert.equal(fn(activeLowDrop, fetchedIso), false);
  }

  assert.equal(
    formatResetTime(full5hSliding.reset_time, 100, {
      window: '5h',
      fetchedAt: fetchedIso,
      remainingFraction: 1,
    }),
    '满额待用 · 尚未开始计时'
  );
  assert.equal(
    formatResetTime(undefined, 100, {
      window: '5h',
      fetchedAt: fetchedIso,
      remainingFraction: 1,
    }),
    '满额待用 · 尚未开始计时'
  );
  assert.match(
    formatResetTime(activeLowDrop.reset_time, 99.8, {
      window: '5h',
      fetchedAt: fetchedIso,
      remainingFraction: 0.998,
    }),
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
      { name: 'Gemini Models', buckets: [fullWeeklySliding, full5hSliding] },
      { name: 'Claude and GPT models', buckets: [{ ...fullMissing, remaining_fraction: 0.7 }, activeLowDrop] },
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
    maxProfiles: 6,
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
