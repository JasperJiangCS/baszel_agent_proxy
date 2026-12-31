import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

async function createMockPocketBase(roleResolver = () => 'admin', statusResolver = () => 200) {
  const srv = http.createServer((req, res) => {
    const status = statusResolver(req);
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'mock failure' }));
      return;
    }
    const role = roleResolver(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ record: { id: 'u1', role }, token: 'refreshed' }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return srv;
}

const SERVER_PATH = fileURLToPath(new URL('../server.mjs', import.meta.url));
const workDir = mkdtempSync(path.join(tmpdir(), 'agy-concurrency-test-'));
const hostTokenPath = path.join(homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const hostTokenBefore = existsSync(hostTokenPath) ? statSync(hostTokenPath) : null;

async function allocPort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function waitForProxyReady(proc) {
  await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`Proxy startup timeout: ${out}`)), 8_000);
    proc.stdout.on('data', (d) => {
      out += d.toString();
      if (out.includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr.on('data', (d) => {
      out += d.toString();
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Proxy exited early (${code}): ${out}`));
    });
  });
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return;
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  proc.kill('SIGTERM');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3_000))]);
}

let proxyProc = null;
let upstreamServer = null;

after(async () => {
  await stopProcess(proxyProc);
  if (upstreamServer) {
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
  rmSync(workDir, { recursive: true, force: true });
});

test('refresh coalesces concurrent calls, serializes agy CLI, enforces cooldown, handles ineligible backoff, and retains expired email', async () => {
  const primaryHome = path.join(workDir, 'primary-home');
  const primaryAgyDir = path.join(primaryHome, '.gemini', 'antigravity-cli');
  mkdirSync(primaryAgyDir, { recursive: true });
  writeFileSync(path.join(primaryAgyDir, 'antigravity-oauth-token'), 'dummy-token', 'utf8');

  const profilesDir = path.join(workDir, 'profiles');
  const profilesFile = path.join(workDir, 'profiles.json');
  const cacheFile = path.join(workDir, 'cache.json');
  const historyFile = path.join(workDir, 'history.jsonl');

  const invocationLog = path.join(workDir, 'agy-invocations.jsonl');
  const activeCountFile = path.join(workDir, 'agy-active-count.txt');
  const maxConcurrencyFile = path.join(workDir, 'agy-max-concurrency.txt');
  const modeFlagFile = path.join(workDir, 'mock-mode.json');
  writeFileSync(activeCountFile, '0', 'utf8');
  writeFileSync(maxConcurrencyFile, '0', 'utf8');
  writeFileSync(modeFlagFile, JSON.stringify({}), 'utf8');

  const mockAgyBin = path.join(workDir, 'mock-agy.mjs');
  writeFileSync(
    mockAgyBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const activeFile = ${JSON.stringify(activeCountFile)};
const maxFile = ${JSON.stringify(maxConcurrencyFile)};
const logFile = ${JSON.stringify(invocationLog)};
const modeFile = ${JSON.stringify(modeFlagFile)};

const args = process.argv.slice(2);
const cur = Number(readFileSync(activeFile, 'utf8') || 0) + 1;
writeFileSync(activeFile, String(cur), 'utf8');
const prevMax = Number(readFileSync(maxFile, 'utf8') || 0);
if (cur > prevMax) writeFileSync(maxFile, String(cur), 'utf8');

appendFileSync(logFile, JSON.stringify({ t: Date.now(), home: process.env.HOME, args }) + '\\n');
await new Promise((r) => setTimeout(r, 180));

const now = Date.now();
const dec = Math.max(0, Number(readFileSync(activeFile, 'utf8') || 1) - 1);
writeFileSync(activeFile, String(dec), 'utf8');

const modes = JSON.parse(readFileSync(modeFile, 'utf8'));
const homeMode = modes[process.env.HOME] || 'ok';

const lfIdx = args.indexOf('--log-file');
if (lfIdx !== -1 && args[lfIdx + 1]) {
  const email = process.env.HOME === ${JSON.stringify(primaryHome)}
    ? 'primary@example.com'
    : process.env.HOME.endsWith('account-3')
      ? 'loc@example.com'
      : 'second@example.com';
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + email + '\\n', 'utf8');
}

if (args.includes('/usage')) {
  if (homeMode === 'ineligible_location') {
    const msg = 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.';
    console.log('error: ' + msg);
    console.log(JSON.stringify({ status: 'ERROR', error: msg }));
    process.exit(1);
  }
  if (homeMode === 'unauthenticated') {
    console.error('You are not logged into Antigravity.');
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'ok',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 4 Neon',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9, reset_time: new Date(now + 3600_000).toISOString() },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: new Date(now + 86400_000).toISOString() },
            ],
          },
        ],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 42 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-neon-high Gemini 4 Neon (High)');
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
}
`,
    'utf8'
  );
  chmodSync(mockAgyBin, 0o755);

  upstreamServer = await createMockPocketBase();
  const upstreamPort = upstreamServer.address().port;

  const proxyPort = await allocPort();

  proxyProc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(proxyPort),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(upstreamPort),
      AGY_BIN: mockAgyBin,
      PRIMARY_HOME_DIR: primaryHome,
      PROFILES_DIR: profilesDir,
      PROFILES_FILE: profilesFile,
      CACHE_FILE: cacheFile,
      HISTORY_FILE: historyFile,
      WAKEUP_STATE_FILE: path.join(workDir, 'wakeup-state.json'),
      POLL_INTERVAL_MS: '600000',
      MANUAL_COOLDOWN_MS: '15000',
      AUTO_POLL_FRESH_MS: '60000',
      INELIGIBLE_BACKOFF_MS: '3600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

    await waitForProxyReady(proxyProc);

  const baseUrl = `http://127.0.0.1:${proxyPort}`;
  const authHeaders = { Authorization: 'Bearer test-pb-token', 'Content-Type': 'application/json' };

  await new Promise((r) => setTimeout(r, 50));

  // Coalesce concurrent manual refreshes during active initial poll
  const [r1, r2] = await Promise.all([
    fetch(`${baseUrl}/_agy/refresh`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ profileId: 'primary' }) }).then((r) => r.json()),
    fetch(`${baseUrl}/_agy/refresh`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ profileId: 'primary' }) }).then((r) => r.json()),
  ]);
  assert.equal(r1.status, 'ok');
  assert.equal(r2.status, 'ok');
  assert.equal(r1.coalesced, true);
  assert.equal(r2.coalesced, true);
  assert.equal(r1.maxProfiles, 20);

  const readUsageCount = () =>
    readFileSync(invocationLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.args.includes('/usage')).length;
  assert.equal(readUsageCount(), 1);

  // Cooldown check
  const r3 = await fetch(`${baseUrl}/_agy/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ profileId: 'primary' }),
  }).then((r) => r.json());
  assert.ok(r3.cooldownRemainingSec > 0);
  assert.equal(r3.coalesced, false);
  assert.equal(readUsageCount(), 1);

  // Enable account-2 and run concurrent refresh + details?fresh=1
  const acc2AgyDir = path.join(profilesDir, 'account-2', '.gemini', 'antigravity-cli');
  mkdirSync(path.join(acc2AgyDir, 'conversations'), { recursive: true });
  writeFileSync(path.join(acc2AgyDir, 'antigravity-oauth-token'), 'dummy-token-2', 'utf8');

  const [acc2A, acc2B, detailsPrimary] = await Promise.all([
    fetch(`${baseUrl}/_agy/refresh`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ profileId: 'account-2' }) }).then((r) => r.json()),
    fetch(`${baseUrl}/_agy/refresh`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ profileId: 'account-2' }) }).then((r) => r.json()),
    fetch(`${baseUrl}/_agy/details?profile=primary&fresh=1`, { headers: authHeaders }).then((r) => r.json()),
  ]);
  assert.equal(acc2A.status, 'ok');
  assert.equal(acc2B.status, 'ok');
  assert.equal(acc2A.coalesced !== acc2B.coalesced, true);
  assert.equal(detailsPrimary.profileId, 'primary');
  assert.equal(Number(readFileSync(maxConcurrencyFile, 'utf8')), 1);

  // Create account-3 and verify ineligible_location handling & full clean message
  const created3 = await fetch(`${baseUrl}/_agy/profiles`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ label: '副账号1' }),
  }).then((r) => r.json());
  assert.equal(created3.profile.id, 'account-3');

  const acc3Home = path.join(profilesDir, 'account-3');
  mkdirSync(path.join(acc3Home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(acc3Home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'dummy-3', 'utf8');
  writeFileSync(modeFlagFile, JSON.stringify({ [acc3Home]: 'ineligible_location' }), 'utf8');

  const rInelig = await fetch(`${baseUrl}/_agy/refresh`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ profileId: 'account-3' }),
  }).then((r) => r.json());
  assert.equal(rInelig.status, 'ineligible');
  assert.equal(rInelig.errorKind, 'ineligible_location');
  assert.equal(rInelig.stale, false);
  assert.match(rInelig.lastError, /not currently available in your location/);
  assert.ok(Date.parse(rInelig.nextRefreshAt) - Date.now() > 30 * 60_000);

  if (hostTokenBefore && existsSync(hostTokenPath)) {
    const after = statSync(hostTokenPath);
    assert.equal(after.mtimeMs, hostTokenBefore.mtimeMs);
    assert.equal(after.size, hostTokenBefore.size);
  }
});

test('previously authenticated profile retains accountEmail and sets errorKind=expired when token becomes invalid', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-expired-test-'));
  const primaryHome = path.join(subDir, 'primary-home');
  mkdirSync(path.join(primaryHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(primaryHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'tok', 'utf8');

  const modeFile = path.join(subDir, 'mode.txt');
  writeFileSync(modeFile, 'ok', 'utf8');

  const mockBin = path.join(subDir, 'mock-agy.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const lfIdx = args.indexOf('--log-file');
if (lfIdx !== -1 && args[lfIdx + 1]) {
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as expired@example.com\\n', 'utf8');
}
if (args.includes('/usage')) {
  if (mode === 'expired') {
    console.error('You are not logged into Antigravity.');
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { description: 'ok', groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 1 }] }] } },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 10 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-neon-high Gemini 4 Neon (High)');
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase();
  const port = await allocPort();

  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(port),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(up.address().port),
      AGY_BIN: mockBin,
      PRIMARY_HOME_DIR: primaryHome,
      PROFILES_DIR: path.join(subDir, 'profiles'),
      PROFILES_FILE: path.join(subDir, 'profiles.json'),
      CACHE_FILE: path.join(subDir, 'cache.json'),
      HISTORY_FILE: path.join(subDir, 'history.jsonl'),
      WAKEUP_STATE_FILE: path.join(subDir, 'wakeup-state.json'),
      POLL_INTERVAL_MS: '600000',
      MANUAL_COOLDOWN_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForProxyReady(proc);

    const headers = { Authorization: 'Bearer test-tok', 'Content-Type': 'application/json' };
    // Wait for initial poll to finish
    let usage;
    for (let i = 0; i < 20; i++) {
      usage = await fetch(`http://127.0.0.1:${port}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      if (usage.status === 'ok') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(usage.status, 'ok');
    assert.equal(usage.accountEmail, 'expired@example.com');

    // Now expire the token and trigger manual refresh
    writeFileSync(modeFile, 'expired', 'utf8');
    const expiredRes = await fetch(`http://127.0.0.1:${port}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'primary' }),
    }).then((r) => r.json());

    assert.equal(expiredRes.status, 'unauthenticated');
    assert.equal(expiredRes.errorKind, 'expired');
    assert.equal(expiredRes.accountEmail, 'expired@example.com');
    assert.match(expiredRes.lastError, /过期/);
  } finally {
    await stopProcess(proc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});


test('deduplicates same accountEmail across profiles, propagates snapshots, re-verifies on token change, and updates dynamically on switch or expiry', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-dedup-test-'));
  const pHome = path.join(subDir, 'primary-home');
  const profilesDir = path.join(subDir, 'profiles');
  const profilesFile = path.join(subDir, 'profiles.json');
  const cacheFile = path.join(subDir, 'cache.json');
  const historyFile = path.join(subDir, 'history.jsonl');
  const invocationLog = path.join(subDir, 'invocations.jsonl');
  const stateFile = path.join(subDir, 'mock-state.json');

  const acc2Home = path.join(profilesDir, 'account-2');
  const acc3Home = path.join(profilesDir, 'account-3');
  const acc2Token = path.join(acc2Home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

  mkdirSync(path.join(pHome, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(path.join(acc2Home, '.gemini', 'antigravity-cli'), { recursive: true });
  mkdirSync(path.join(acc3Home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(pHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'tok-p', 'utf8');
  writeFileSync(acc2Token, 'tok-2', 'utf8');
  writeFileSync(path.join(acc3Home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'tok-3', 'utf8');

  writeFileSync(
    profilesFile,
    JSON.stringify({
      version: 1,
      profiles: [
        { id: 'primary', label: '主账号', isPrimary: true, homeDir: pHome },
        { id: 'account-2', label: '副号1', isPrimary: false, homeDir: acc2Home },
        { id: 'account-3', label: '副号2', isPrimary: false, homeDir: acc3Home },
      ],
    }),
    'utf8'
  );

  const mockState = {
    [pHome]: { email: 'Same@Example.com', fraction: 0.9, mode: 'ok' },
    [acc2Home]: { email: 'same@example.com', fraction: 0.9, mode: 'ok' },
    [acc3Home]: { email: 'other@example.com', fraction: 0.8, mode: 'ok' },
  };
  writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');

  const mockBin = path.join(subDir, 'mock-agy.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const home = process.env.HOME;
appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify({ home, args }) + '\\n');
const all = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
const st = all[home] || { email: 'unknown@example.com', fraction: 1, mode: 'ok' };
const lfIdx = args.indexOf('--log-file');
if (lfIdx !== -1 && args[lfIdx + 1]) {
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + st.email + '\\n', 'utf8');
}
const now = Date.now();
if (args.includes('/usage')) {
  if (st.mode === 'unauthenticated') {
    console.error('You are not logged into Antigravity.');
    process.exit(1);
  }
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'ok',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_fraction: st.fraction, reset_time: new Date(now + 3600_000).toISOString() },
            ],
          },
        ],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 50 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-neon-high Gemini 4 Neon (High)');
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase();

  const spawnProxy = async () => {
    const port = await allocPort();
    const proc = spawn(process.execPath, [SERVER_PATH], {
      env: {
        PATH: process.env.PATH,
        LISTEN_HOST: '127.0.0.1',
        LISTEN_PORT: String(port),
        UPSTREAM_HOST: '127.0.0.1',
        UPSTREAM_PORT: String(up.address().port),
        AGY_BIN: mockBin,
        PRIMARY_HOME_DIR: pHome,
        PROFILES_DIR: profilesDir,
        PROFILES_FILE: profilesFile,
        CACHE_FILE: cacheFile,
        HISTORY_FILE: historyFile,
        WAKEUP_STATE_FILE: path.join(subDir, 'wakeup-state.json'),
        POLL_INTERVAL_MS: '600000',
        MANUAL_COOLDOWN_MS: '0',
        AUTO_POLL_FRESH_MS: '0',
        PROFILE_STAGGER_MS: '0',
        DEDUP_VERIFY_INTERVAL_MS: '3600000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForProxyReady(proc);
    return { proc, baseUrl: `http://127.0.0.1:${port}` };
  };

  const stopProc = async (proc) => {
    if (proc && proc.exitCode === null) {
      proc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 250));
    }
  };

  const countUsageCallsFor = (homeDir) => {
    if (!existsSync(invocationLog)) return 0;
    return readFileSync(invocationLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.home === homeDir && e.args.includes('/usage')).length;
  };

  const headers = { Authorization: 'Bearer test-dedup-tok', 'Content-Type': 'application/json' };
  const waitUntil = async (fn) => {
    for (let i = 0; i < 40; i++) {
      const res = await fn();
      if (res) return res;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error('Timed out waiting for condition');
  };

  let currentProc = null;
  try {
    // 1. Initial boot verifies all 3 profiles once and marks account-2 as shared with primary.
    let srv = await spawnProxy();
    currentProc = srv.proc;

    const u1 = await waitUntil(async () => {
      const u = await fetch(`${srv.baseUrl}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      const allOk =
        Array.isArray(u.profiles) &&
        u.profiles.length === 3 &&
        u.profiles.every((p) => p.status === 'ok' && p.fetchedAt);
      return allOk ? u : null;
    });

    assert.equal(countUsageCallsFor(pHome), 1);
    assert.equal(countUsageCallsFor(acc2Home), 1);
    assert.equal(countUsageCallsFor(acc3Home), 1);

    const pMain1 = u1.profiles.find((p) => p.id === 'primary');
    const pAcc2_1 = u1.profiles.find((p) => p.id === 'account-2');
    const pAcc3_1 = u1.profiles.find((p) => p.id === 'account-3');
    assert.equal(pMain1.sharedWithProfileId, null);
    assert.equal(pAcc2_1.sharedWithProfileId, 'primary');
    assert.equal(pAcc2_1.sharedWithProfileLabel, '主账号');
    assert.equal(pAcc3_1.sharedWithProfileId, null);
    assert.equal('tokenMtimeMs' in pAcc2_1, false);

    // 2. Manual refresh on primary propagates immediately to account-2 with zero CLI call for account-2.
    mockState[pHome].fraction = 0.55;
    writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');
    const manPrim = await fetch(`${srv.baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'primary' }),
    }).then((r) => r.json());
    assert.equal(manPrim.groups[0].buckets[0].remaining_fraction, 0.55);
    const mirAcc2 = manPrim.profiles.find((p) => p.id === 'account-2');
    assert.equal(mirAcc2.groups[0].buckets[0].remaining_fraction, 0.55);
    assert.equal(mirAcc2.sharedWithProfileId, 'primary');
    assert.equal(countUsageCallsFor(pHome), 2);
    assert.equal(countUsageCallsFor(acc2Home), 1);

    // 3. Restart on persisted cache.json (next poll cycle): skips agy for account-2 while polling primary & account-3.
    await stopProc(currentProc);
    currentProc = null;
    mockState[pHome].fraction = 0.44;
    mockState[acc3Home].fraction = 0.77;
    writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');

    srv = await spawnProxy();
    currentProc = srv.proc;

    const u2 = await waitUntil(async () => {
      const u = await fetch(`${srv.baseUrl}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      const p1 = u.profiles?.find((p) => p.id === 'primary');
      const p3 = u.profiles?.find((p) => p.id === 'account-3');
      return p1?.groups?.[0]?.buckets?.[0]?.remaining_fraction === 0.44 &&
        p3?.groups?.[0]?.buckets?.[0]?.remaining_fraction === 0.77
        ? u
        : null;
    });

    assert.equal(countUsageCallsFor(pHome), 3);
    assert.equal(countUsageCallsFor(acc3Home), 2);
    assert.equal(countUsageCallsFor(acc2Home), 1);
    const pAcc2_2 = u2.profiles.find((p) => p.id === 'account-2');
    assert.equal(pAcc2_2.groups[0].buckets[0].remaining_fraction, 0.44);
    assert.equal(pAcc2_2.sharedWithProfileId, 'primary');

    // 4. Manual refresh directly on account-2 always runs a real CLI query.
    await fetch(`${srv.baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-2' }),
    }).then((r) => r.json());
    assert.equal(countUsageCallsFor(acc2Home), 2);

    // 5. Modifying account-2 token file mtime + switching email triggers re-verify on next cycle and clears sharedWithProfileId.
    await stopProc(currentProc);
    currentProc = null;
    writeFileSync(acc2Token, 'tok-2-updated', 'utf8');
    const futureSec = Date.now() / 1000 + 5;
    utimesSync(acc2Token, futureSec, futureSec);
    mockState[acc2Home] = { email: 'switched@example.com', fraction: 0.66, mode: 'ok' };
    mockState[pHome].fraction = 0.33;
    writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');

    srv = await spawnProxy();
    currentProc = srv.proc;

    const u3 = await waitUntil(async () => {
      const u = await fetch(`${srv.baseUrl}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      const p2 = u.profiles?.find((p) => p.id === 'account-2');
      return p2?.accountEmail === 'switched@example.com' ? u : null;
    });
    assert.equal(countUsageCallsFor(acc2Home), 3);
    const pAcc2_3 = u3.profiles.find((p) => p.id === 'account-2');
    assert.equal(pAcc2_3.groups[0].buckets[0].remaining_fraction, 0.66);
    assert.equal(pAcc2_3.sharedWithProfileId, null);

    // 6. Switching primary to other@example.com dynamically marks account-3 as shared with primary.
    mockState[pHome] = { email: 'other@example.com', fraction: 0.22, mode: 'ok' };
    writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');
    const switchedRes = await fetch(`${srv.baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'primary' }),
    }).then((r) => r.json());
    const pAcc3Switched = switchedRes.profiles.find((p) => p.id === 'account-3');
    const pAcc2Switched = switchedRes.profiles.find((p) => p.id === 'account-2');
    assert.equal(pAcc2Switched.sharedWithProfileId, null);
    assert.equal(pAcc3Switched.sharedWithProfileId, 'primary');
    assert.equal(pAcc3Switched.sharedWithProfileLabel, '主账号');
    assert.equal(pAcc3Switched.groups[0].buckets[0].remaining_fraction, 0.22);

    // 7. Expiring primary clears account-3.sharedWithProfileId immediately so account-3 resurfaces.
    mockState[pHome] = { email: 'other@example.com', fraction: 0.22, mode: 'unauthenticated' };
    writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');
    const expiredPrimaryRes = await fetch(`${srv.baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'primary' }),
    }).then((r) => r.json());
    assert.equal(expiredPrimaryRes.status, 'unauthenticated');
    assert.equal(expiredPrimaryRes.errorKind, 'expired');
    const pAcc3AfterExpire = expiredPrimaryRes.profiles.find((p) => p.id === 'account-3');
    assert.equal(pAcc3AfterExpire.sharedWithProfileId, null);
    assert.equal(pAcc3AfterExpire.status, 'ok');

    if (hostTokenBefore && existsSync(hostTokenPath)) {
      const after = statSync(hostTokenPath);
      assert.equal(after.mtimeMs, hostTokenBefore.mtimeMs);
      assert.equal(after.size, hostTokenBefore.size);
    }
  } finally {
    await stopProc(currentProc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});

test('wakeup triggers lightweight ping without reply text, always deletes ephemeral conversation on success or failure, and auto-activates double-full weekly pools once', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-wakeup-test-'));
  const pHome = path.join(subDir, 'primary-home');
  const profilesDir = path.join(subDir, 'profiles');
  const acc2Home = path.join(profilesDir, 'account-2');
  const acc3Home = path.join(profilesDir, 'account-3');
  const profilesFile = path.join(subDir, 'profiles.json');
  const cacheFile = path.join(subDir, 'cache.json');
  const historyFile = path.join(subDir, 'history.jsonl');
  const wakeupStateFile = path.join(subDir, 'wakeup-state.json');
  const invocationLog = path.join(subDir, 'invocations.jsonl');
  const cleanLog = path.join(subDir, 'clean.jsonl');
  const stateFile = path.join(subDir, 'mock-state.json');

  for (const h of [pHome, acc2Home, acc3Home]) {
    const convDir = path.join(h, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    writeFileSync(path.join(h, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'tok', 'utf8');
  }
  const unrelatedPrimaryConvId = '99999999-9999-4999-8999-999999999999';
  const unrelatedPrimaryDb = path.join(
    pHome,
    '.gemini',
    'antigravity-cli',
    'conversations',
    `${unrelatedPrimaryConvId}.db`
  );
  writeFileSync(unrelatedPrimaryDb, 'keep-me', 'utf8');

  writeFileSync(
    profilesFile,
    JSON.stringify({
      version: 1,
      profiles: [
        { id: 'primary', label: '主账号', isPrimary: true, homeDir: pHome },
        { id: 'account-2', label: '副号1', isPrimary: false, homeDir: acc2Home },
        { id: 'account-3', label: '副号2', isPrimary: false, homeDir: acc3Home },
      ],
    }),
    'utf8'
  );

  const mockState = {
    [pHome]: {
      email: 'doublefull@example.com',
      geminiWeekly: 1,
      gemini5h: 1,
      tWeekly: 1,
      t5h: 1,
      autoConsumedAfterWakeup: { geminiWeekly: 0.998, gemini5h: 0.995 },
      fail3p: false,
    },
    [acc2Home]: {
      email: 'doublefull@example.com',
      geminiWeekly: 1,
      gemini5h: 1,
      tWeekly: 1,
      t5h: 1,
    },
    [acc3Home]: {
      email: 'active@example.com',
      geminiWeekly: 0.95,
      gemini5h: 1,
      tWeekly: 0.9,
      t5h: 1,
      fail3p: true,
    },
  };
  writeFileSync(stateFile, JSON.stringify(mockState), 'utf8');

  const mockBin = path.join(subDir, 'mock-agy.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const home = process.env.HOME;
const statePath = ${JSON.stringify(stateFile)};
const invLog = ${JSON.stringify(invocationLog)};
const clnLog = ${JSON.stringify(cleanLog)};

const all = JSON.parse(readFileSync(statePath, 'utf8'));
const st = all[home] || {};
const lfIdx = args.indexOf('--log-file');
const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');

if (args.includes('conversations') && args.includes('clean')) {
  const uuids = args.filter((a) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(a));
  for (const id of uuids) {
    rmSync(path.join(convDir, id + '.db'), { force: true });
  }
  appendFileSync(clnLog, JSON.stringify({ home, uuids }) + '\\n');
  process.exit(0);
}

if (lfIdx !== -1 && args[lfIdx + 1]) {
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + (st.email || 'u@example.com') + '\\n', 'utf8');
}

const now = Date.now();
if (args.includes('/usage')) {
  const g5hReset = new Date(now + 5 * 3600_000 - 15_000).toISOString();
  const gwReset = st.geminiWeekly < 1
    ? new Date(now + 4 * 86400_000).toISOString()
    : new Date(now + 7 * 86400_000 - 15_000).toISOString();
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'ok',
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: st.geminiWeekly ?? 1, reset_time: gwReset },
              { id: 'gemini-5h', window: '5h', remaining_fraction: st.gemini5h ?? 1, reset_time: g5hReset },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: st.tWeekly ?? 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: st.t5h ?? 1 },
            ],
          },
        ],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 50 } } }));
} else if (args.includes('models')) {
  console.log([
    'gemini-4-neon-high Gemini 4 Neon (High)',
    'gemini-4-hydrogen-low Gemini 4 Hydrogen (Low)',
    'claude-opus-5-5-high Claude Opus 5.5 (High)',
    'claude-sonnet-5-5-low Claude Sonnet 5.5 (Low)',
  ].join('\\n'));
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
} else if (args.includes('Reply with OK.')) {
  const modelIdx = args.indexOf('--model');
  const modelId = modelIdx !== -1 ? args[modelIdx + 1] : '';
  const convId = randomUUID();
  writeFileSync(path.join(convDir, convId + '.db'), 'ephemeral', 'utf8');
  if (lfIdx !== -1 && args[lfIdx + 1]) {
    writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + st.email + '\\nconversation_id=' + convId + '\\n', 'utf8');
  }
  appendFileSync(invLog, JSON.stringify({ home, modelId, convId, args }) + '\\n');

  if (modelId.startsWith('claude') && st.fail3p) {
    const errMsg = 'Upstream 503 overloaded';
    console.error(JSON.stringify({ status: 'ERROR', conversation_id: convId, error: errMsg }));
    process.exit(1);
  }

  if (st.autoConsumedAfterWakeup) {
    st.geminiWeekly = st.autoConsumedAfterWakeup.geminiWeekly;
    st.gemini5h = st.autoConsumedAfterWakeup.gemini5h;
  } else if (modelId.startsWith('gemini')) {
    st.gemini5h = 0.994;
  }
  all[home] = st;
  writeFileSync(statePath, JSON.stringify(all), 'utf8');
  console.log(JSON.stringify({ status: 'SUCCESS', conversation_id: convId, response: 'SECRET_REPLY_BODY' }));
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase();

  const proxyPort = await allocPort();

  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(proxyPort),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(up.address().port),
      AGY_BIN: mockBin,
      PRIMARY_HOME_DIR: pHome,
      PROFILES_DIR: profilesDir,
      PROFILES_FILE: profilesFile,
      CACHE_FILE: cacheFile,
      HISTORY_FILE: historyFile,
      WAKEUP_STATE_FILE: wakeupStateFile,
      POLL_INTERVAL_MS: '600000',
      MANUAL_COOLDOWN_MS: '0',
      MANUAL_WAKEUP_COOLDOWN_MS: '15000',
      AUTO_POLL_FRESH_MS: '0',
      PROFILE_STAGGER_MS: '0',
      AUTO_WEEKLY_WAKEUP_JITTER_MIN_MS: '120',
      AUTO_WEEKLY_WAKEUP_JITTER_MAX_MS: '200',
      AUTO_WEEKLY_WAKEUP_COOLDOWN_MS: '518400000',
      AUTO_WEEKLY_WAKEUP_RETRY_MS: '21600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${proxyPort}`;
  const headers = { Authorization: 'Bearer test-wakeup-tok', 'Content-Type': 'application/json' };

  const readInvocations = () =>
    existsSync(invocationLog)
      ? readFileSync(invocationLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  const readCleanLogs = () =>
    existsSync(cleanLog)
      ? readFileSync(cleanLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];

  try {
    await waitForProxyReady(proc);

    // 1. Auto-weekly activates double-full primary once, skips duplicate account-2 & active account-3, and cleans up DB.
    let autoPrimary = null;
    for (let i = 0; i < 60; i++) {
      const u = await fetch(`${baseUrl}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      const p1 = u.profiles?.find((p) => p.id === 'primary');
      if (p1?.wakeup?.gemini?.lastTrigger === 'auto-weekly' && p1.groups?.[0]?.buckets?.[0]?.remaining_fraction === 0.998) {
        autoPrimary = p1;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(autoPrimary, 'Expected auto-weekly wakeup to fire on double-full primary');
    assert.equal(autoPrimary.wakeup.gemini.lastStatus, 'ok');
    assert.equal(autoPrimary.wakeup.gemini.lastModel, 'Gemini 4 Hydrogen (Low)');

    const inv1 = readInvocations();
    assert.equal(inv1.filter((e) => e.home === pHome).length, 1);
    assert.equal(inv1.filter((e) => e.home === acc2Home).length, 0);
    assert.equal(inv1.filter((e) => e.home === acc3Home).length, 0);
    assert.equal(inv1[0].modelId, 'gemini-4-hydrogen-low');

    // Unrelated conversation DB on primary stays intact while ephemeral wakeup DB was cleaned.
    assert.equal(existsSync(unrelatedPrimaryDb), true);
    const primaryConvFiles = readdirSync(path.join(pHome, '.gemini', 'antigravity-cli', 'conversations'));
    assert.deepEqual(primaryConvFiles, [`${unrelatedPrimaryConvId}.db`]);
    assert.ok(readCleanLogs().some((c) => c.home === pHome && c.uuids.includes(inv1[0].convId)));
    assert.equal(statSync(wakeupStateFile).mode & 0o777, 0o600);

    // 2. Manual wakeup on account-3 (gemini) succeeds without leaking reply text, updates usage, and deletes ephemeral DB.
    const manualOk = await fetch(`${baseUrl}/_agy/wakeup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-3', pool: 'gemini' }),
    }).then((r) => r.json());
    assert.equal(manualOk.ok, true);
    assert.equal(manualOk.succeeded, true);
    assert.equal(manualOk.modelLabel, 'Gemini 4 Hydrogen (Low)');
    assert.equal('reply' in manualOk, false);
    assert.equal(JSON.stringify(manualOk).includes('SECRET_REPLY_BODY'), false);
    assert.equal(JSON.stringify(readFileSync(wakeupStateFile, 'utf8')).includes('SECRET_REPLY_BODY'), false);
    const acc3Gemini5h = manualOk.usage.groups
      .find((g) => g.name === 'Gemini Models')
      .buckets.find((b) => b.window === '5h');
    assert.equal(acc3Gemini5h.remaining_fraction, 0.994);
    assert.deepEqual(readdirSync(path.join(acc3Home, '.gemini', 'antigravity-cli', 'conversations')), []);

    // Manual cooldown blocks immediate repeat.
    const manualCool = await fetch(`${baseUrl}/_agy/wakeup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-3', pool: 'gemini' }),
    }).then((r) => r.json());
    assert.equal(manualCool.skipped, true);
    assert.ok(manualCool.cooldownRemainingSec > 0);
    assert.equal(readInvocations().filter((e) => e.home === acc3Home).length, 1);

    // 3. Manual wakeup failure on account-3 (3p) records error AND STILL deletes created conversation DB.
    const manualFail = await fetch(`${baseUrl}/_agy/wakeup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-3', pool: '3p' }),
    }).then((r) => r.json());
    assert.equal(manualFail.ok, true);
    assert.equal(manualFail.succeeded, false);
    assert.match(manualFail.error, /Upstream 503 overloaded/);
    assert.equal(manualFail.wakeup.lastStatus, 'error');
    assert.equal(manualFail.wakeup.lastTrigger, 'manual');
    const acc3Invocations = readInvocations().filter((e) => e.home === acc3Home);
    assert.equal(acc3Invocations.length, 2);
    assert.equal(acc3Invocations[1].modelId, 'claude-sonnet-5-5-low');
    assert.ok(
      readCleanLogs().some((c) => c.home === acc3Home && c.uuids.includes(acc3Invocations[1].convId))
    );
    assert.deepEqual(readdirSync(path.join(acc3Home, '.gemini', 'antigravity-cli', 'conversations')), []);

    // 4. Wakeup config route validates and persists toggles.
    const badCfgResp = await fetch(`${baseUrl}/_agy/wakeup/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pools: [] }),
    });
    assert.equal(badCfgResp.status, 400);

    const updatedCfg = await fetch(`${baseUrl}/_agy/wakeup/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false, pools: ['gemini', '3p'] }),
    }).then((r) => r.json());
    assert.equal(updatedCfg.ok, true);
    assert.deepEqual(updatedCfg.wakeupConfig, { enabled: false, pools: ['gemini', '3p'] });
    assert.deepEqual(JSON.parse(readFileSync(wakeupStateFile, 'utf8')).config, {
      enabled: false,
      pools: ['gemini', '3p'],
    });
    assert.equal(statSync(wakeupStateFile).mode & 0o777, 0o600);

    if (hostTokenBefore && existsSync(hostTokenPath)) {
      const after = statSync(hostTokenPath);
      assert.equal(after.mtimeMs, hostTokenBefore.mtimeMs);
      assert.equal(after.size, hostTokenBefore.size);
    }
  } finally {
    await stopProcess(proc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});


test('manual high-priority refresh preempts queued background profiles while preserving CLI concurrency 1', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-priority-test-'));
  const pHome = path.join(subDir, 'primary-home');
  const profilesDir = path.join(subDir, 'profiles');
  const acc2Home = path.join(profilesDir, 'account-2');
  const acc3Home = path.join(profilesDir, 'account-3');
  const acc4Home = path.join(profilesDir, 'account-4');
  const profilesFile = path.join(subDir, 'profiles.json');
  const cacheFile = path.join(subDir, 'cache.json');
  const historyFile = path.join(subDir, 'history.jsonl');
  const wakeupStateFile = path.join(subDir, 'wakeup-state.json');
  const invLog = path.join(subDir, 'invocations.jsonl');
  const activeFile = path.join(subDir, 'active.txt');
  const maxFile = path.join(subDir, 'max.txt');
  writeFileSync(activeFile, '0', 'utf8');
  writeFileSync(maxFile, '0', 'utf8');

  for (const h of [pHome, acc2Home, acc3Home, acc4Home]) {
    const dir = path.join(h, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'antigravity-oauth-token'), 'tok', 'utf8');
  }

  writeFileSync(
    profilesFile,
    JSON.stringify({
      version: 1,
      profiles: [
        { id: 'primary', label: '主账号', isPrimary: true, homeDir: pHome },
        { id: 'account-2', label: '号2', isPrimary: false, homeDir: acc2Home },
        { id: 'account-3', label: '号3', isPrimary: false, homeDir: acc3Home },
        { id: 'account-4', label: '号4', isPrimary: false, homeDir: acc4Home },
      ],
    }),
    'utf8'
  );

  const mockBin = path.join(subDir, 'mock-agy.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const active = Number(readFileSync(${JSON.stringify(activeFile)}, 'utf8') || 0) + 1;
writeFileSync(${JSON.stringify(activeFile)}, String(active), 'utf8');
const prevMax = Number(readFileSync(${JSON.stringify(maxFile)}, 'utf8') || 0);
if (active > prevMax) writeFileSync(${JSON.stringify(maxFile)}, String(active), 'utf8');

const args = process.argv.slice(2);
const home = process.env.HOME;
appendFileSync(${JSON.stringify(invLog)}, JSON.stringify({ home, args }) + '\\n');
await new Promise((r) => setTimeout(r, 120));

const dec = Math.max(0, Number(readFileSync(${JSON.stringify(activeFile)}, 'utf8') || 1) - 1);
writeFileSync(${JSON.stringify(activeFile)}, String(dec), 'utf8');

const emailMap = {
  [${JSON.stringify(pHome)}]: 'p@example.com',
  [${JSON.stringify(acc2Home)}]: 'a2@example.com',
  [${JSON.stringify(acc3Home)}]: 'a3@example.com',
  [${JSON.stringify(acc4Home)}]: 'a4@example.com',
};
const lfIdx = args.indexOf('--log-file');
if (lfIdx !== -1 && args[lfIdx + 1]) {
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + (emailMap[home] || 'u@example.com') + '\\n', 'utf8');
}
if (args.includes('/usage')) {
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'ok',
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.9 }] }],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 10 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-hydrogen-low Gemini 4 Hydrogen (Low)');
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase();
  const port = await allocPort();

  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(port),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(up.address().port),
      AGY_BIN: mockBin,
      PRIMARY_HOME_DIR: pHome,
      PROFILES_DIR: profilesDir,
      PROFILES_FILE: profilesFile,
      CACHE_FILE: cacheFile,
      HISTORY_FILE: historyFile,
      WAKEUP_STATE_FILE: wakeupStateFile,
      POLL_INTERVAL_MS: '600000',
      PROFILE_STAGGER_MS: '0',
      MANUAL_COOLDOWN_MS: '0',
      AUTO_POLL_FRESH_MS: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer test-prio-tok', 'Content-Type': 'application/json' };
  const readUsageHomes = () =>
    existsSync(invLog)
      ? readFileSync(invLog, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .filter((e) => e.args.includes('/usage'))
          .map((e) => e.home)
      : [];

  try {
    await waitForProxyReady(proc);
    // Wait until background poll starts primary /usage.
    for (let i = 0; i < 40; i++) {
      if (readUsageHomes().includes(pHome)) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const manualRes = await fetch(`${baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-4' }),
    }).then((r) => r.json());
    assert.equal(manualRes.status, 'ok');
    assert.equal(manualRes.maxProfiles, 20);

    // Wait for remaining background poll profiles to finish.
    for (let i = 0; i < 60; i++) {
      const homes = readUsageHomes();
      if (homes.includes(acc2Home) && homes.includes(acc3Home)) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const usageOrder = readUsageHomes();
    assert.ok(usageOrder.indexOf(acc4Home) !== -1);
    assert.ok(usageOrder.indexOf(acc2Home) !== -1);
    assert.ok(usageOrder.indexOf(acc3Home) !== -1);
    assert.ok(usageOrder.indexOf(acc4Home) < usageOrder.indexOf(acc2Home));
    assert.ok(usageOrder.indexOf(acc4Home) < usageOrder.indexOf(acc3Home));
    assert.equal(Number(readFileSync(maxFile, 'utf8')), 1);
  } finally {
    await stopProcess(proc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});


test('promoteProfileToPrimary syncs credentials without OAuth relogin, auto-backs up sole primary once, preserves host conversations/settings, and updates mirroring', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-promote-test-'));
  const pHome = path.join(subDir, 'primary-home');
  const profilesDir = path.join(subDir, 'profiles');
  const acc2Home = path.join(profilesDir, 'account-2');
  const acc3Home = path.join(profilesDir, 'account-3');
  const acc4Home = path.join(profilesDir, 'account-4');
  const profilesFile = path.join(subDir, 'profiles.json');
  const cacheFile = path.join(subDir, 'cache.json');
  const historyFile = path.join(subDir, 'history.jsonl');
  const wakeupStateFile = path.join(subDir, 'wakeup-state.json');

  const writeCreds = (home, tokenVal, projId, acpState) => {
    const agyDir = path.join(home, '.gemini', 'antigravity-cli');
    mkdirSync(path.join(agyDir, 'cache'), { recursive: true });
    mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
    writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), tokenVal, { mode: 0o600 });
    writeFileSync(path.join(agyDir, 'cache', 'default_project_id.txt'), projId, { mode: 0o600 });
    writeFileSync(path.join(agyDir, 'cache', 'acp-auth-state.json'), acpState, { mode: 0o600 });
  };

  writeCreds(pHome, 'TOK_SOLE_MAIN', 'proj-sole-main', '{"acct":"sole"}');
  writeFileSync(
    path.join(pHome, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({ model: 'Gemini 4 Neon (High)', useG1Credits: true }),
    'utf8'
  );
  writeFileSync(
    path.join(pHome, '.gemini', 'antigravity-cli', 'cache', 'antigravity-keyring-unavailable'),
    '1',
    'utf8'
  );
  const hostConvDb = path.join(
    pHome,
    '.gemini',
    'antigravity-cli',
    'conversations',
    '11111111-1111-4111-8111-111111111111.db'
  );
  writeFileSync(hostConvDb, 'host-conv-sqlite', 'utf8');

  writeCreds(acc2Home, 'TOK_SUB_2', 'proj-sub-2', '{"acct":"sub2"}');
  writeCreds(acc3Home, 'TOK_SUB_3', 'proj-sub-3', '{"acct":"sub3"}');
  mkdirSync(path.join(acc4Home, '.gemini', 'antigravity-cli'), { recursive: true });

  writeFileSync(
    profilesFile,
    JSON.stringify({
      version: 1,
      profiles: [
        { id: 'primary', label: '主账号', isPrimary: true, homeDir: pHome },
        { id: 'account-2', label: '副号A', isPrimary: false, homeDir: acc2Home },
        { id: 'account-3', label: '副号B', isPrimary: false, homeDir: acc3Home },
        { id: 'account-4', label: '未登号', isPrimary: false, homeDir: acc4Home },
      ],
    }),
    'utf8'
  );

  const usageCountFile = path.join(subDir, 'usage-count.txt');
  writeFileSync(usageCountFile, '0', 'utf8');
  const mockBin = path.join(subDir, 'mock-agy.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const home = process.env.HOME;
const tokPath = path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
const tok = existsSync(tokPath) ? readFileSync(tokPath, 'utf8').trim() : '';

const emailByTok = {
  TOK_SOLE_MAIN: 'sole-main@example.com',
  TOK_SUB_2: 'sub2@example.com',
  TOK_SUB_3: 'sub3@example.com',
};
const email = emailByTok[tok];

const lfIdx = args.indexOf('--log-file');
if (lfIdx !== -1 && args[lfIdx + 1] && email) {
  writeFileSync(args[lfIdx + 1], 'OAuth: authenticated successfully as ' + email + '\\n', 'utf8');
}

if (args.includes('/usage')) {
  const prev = Number(readFileSync(${JSON.stringify(usageCountFile)}, 'utf8') || 0);
  writeFileSync(${JSON.stringify(usageCountFile)}, String(prev + 1), 'utf8');
  if (!email) {
    console.error('You are not logged into Antigravity.');
    process.exit(1);
  }
  const frac = tok === 'TOK_SUB_2' ? 0.72 : tok === 'TOK_SUB_3' ? 0.55 : 0.91;
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: tok,
        groups: [
          {
            name: 'Gemini Models',
            buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: frac }],
          },
        ],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 30 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-neon-high Gemini 4 Neon (High)');
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase(
    (req) => (req.headers.authorization === 'non-admin-tok' ? 'user' : 'admin'),
    (req) => (req.headers.authorization === 'outage-tok' ? 502 : 200)
  );
  const port = await allocPort();

  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(port),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(up.address().port),
      GEMINI_APP2API_URL: `http://127.0.0.1:${up.address().port}`,
      AGY_BIN: mockBin,
      PRIMARY_HOME_DIR: pHome,
      PROFILES_DIR: profilesDir,
      PROFILES_FILE: profilesFile,
      CACHE_FILE: cacheFile,
      HISTORY_FILE: historyFile,
      WAKEUP_STATE_FILE: wakeupStateFile,
      POLL_INTERVAL_MS: '600000',
      PROFILE_STAGGER_MS: '0',
      MANUAL_COOLDOWN_MS: '0',
      AUTO_POLL_FRESH_MS: '60000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer test-promote-tok', 'Content-Type': 'application/json' };

  try {
    await waitForProxyReady(proc);

    // Wait until initial poll resolves primary, account-2, account-3.
    let initial = null;
    for (let i = 0; i < 60; i++) {
      const u = await fetch(`${baseUrl}/_agy/usage?profile=primary`, { headers }).then((r) => r.json());
      const p1 = u.profiles?.find((p) => p.id === 'primary');
      const p2 = u.profiles?.find((p) => p.id === 'account-2');
      const p3 = u.profiles?.find((p) => p.id === 'account-3');
      if (p1?.status === 'ok' && p2?.status === 'ok' && p3?.status === 'ok') {
        initial = u;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(initial, 'Expected initial profiles to finish polling');
    assert.equal(initial.accountEmail, 'sole-main@example.com');

    // Error checks: cannot promote primary itself or unauthenticated account-4.
    const errPrimary = await fetch(`${baseUrl}/_agy/profiles/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'primary' }),
    });
    assert.equal(errPrimary.status, 400);

    const errUnauth = await fetch(`${baseUrl}/_agy/profiles/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-4' }),
    });
    assert.equal(errUnauth.status, 400);

    // Security boundary: non-admin receives 403 on local AGY routes; upstream failure returns 503 (never 401).
    for (const [m, p] of [
      ['GET', '/_agy/usage'],
      ['GET', '/_agy/details'],
      ['GET', '/_agy/sub2api/version'],
      ['GET', '/_agy/gemini/usage'],
      ['GET', '/_agy/gemini/version'],
      ['GET', '/_agy/gemini/gateway'],
      ['POST', '/_agy/gemini/refresh'],
      ['POST', '/_agy/gemini/test'],
      ['POST', '/_agy/profiles/promote'],
      ['DELETE', '/_agy/profiles'],
      ['POST', '/_agy/auth/start'],
      ['POST', '/_agy/settings'],
      ['POST', '/_agy/conversations/compact'],
    ]) {
      const denied = await fetch(`${baseUrl}${p}`, {
        method: m,
        headers: { Authorization: 'Bearer non-admin-tok', 'Content-Type': 'application/json' },
        ...(m === 'GET' ? {} : { body: '{}' }),
      });
      assert.equal(denied.status, 403, `Expected 403 for non-admin ${m} ${p}`);
    }
    const outageResp = await fetch(`${baseUrl}/_agy/usage`, {
      headers: { Authorization: 'Bearer outage-tok' },
    });
    assert.equal(outageResp.status, 503);

    // Health exposes deterministic X-Agy-Version matching body assetVersion.
    const healthResp = await fetch(`${baseUrl}/_agy/health`);
    const healthJson = await healthResp.json();
    assert.match(healthJson.assetVersion, /^[0-9a-f]{12}$/);
    assert.equal(healthResp.headers.get('x-agy-version'), healthJson.assetVersion);

    // 1. Promote account-2 -> primary should auto-backup sole-main to account-5, keep host files, fold account-2,
    // and reuse verified cached snapshot with ZERO synchronous /usage CLI calls!
    const usageBeforePromote1 = Number(readFileSync(usageCountFile, 'utf8') || 0);
    const res1 = await fetch(`${baseUrl}/_agy/profiles/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-2' }),
    }).then((r) => r.json());

    assert.equal(res1.ok, true);
    assert.equal(res1.refreshMode, 'cached');
    assert.equal(Number(readFileSync(usageCountFile, 'utf8') || 0), usageBeforePromote1);
    assert.equal(res1.sourceProfileId, 'account-2');
    assert.equal(res1.usage.accountEmail, 'sub2@example.com');
    assert.equal(res1.usage.status, 'ok');
    assert.equal(res1.usage.groups[0].buckets[0].remaining_fraction, 0.72);
    assert.ok(res1.backupProfile, 'Expected unbacked primary sole-main to be auto-backed up');
    assert.equal(res1.backupProfile.id, 'account-5');
    assert.equal(res1.backupProfile.accountEmail, 'sole-main@example.com');
    assert.match(res1.backupProfile.label, /备份·sole-main/);
    assert.equal(res1.profiles.length, 5);

    const backupHome = path.join(profilesDir, 'account-5');
    assert.equal(statSync(backupHome).mode & 0o777, 0o700);
    assert.equal(
      readFileSync(path.join(backupHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8'),
      'TOK_SOLE_MAIN'
    );
    assert.equal(
      statSync(path.join(backupHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')).mode & 0o777,
      0o600
    );

    // Host primary received sub2 auth files AND preserved settings, keyring marker, and host conversation DB.
    const pAgy = path.join(pHome, '.gemini', 'antigravity-cli');
    assert.equal(readFileSync(path.join(pAgy, 'antigravity-oauth-token'), 'utf8'), 'TOK_SUB_2');
    assert.equal(readFileSync(path.join(pAgy, 'cache', 'default_project_id.txt'), 'utf8'), 'proj-sub-2');
    assert.equal(readFileSync(path.join(pAgy, 'cache', 'acp-auth-state.json'), 'utf8'), '{"acct":"sub2"}');
    assert.equal(statSync(path.join(pAgy, 'antigravity-oauth-token')).mode & 0o777, 0o600);
    assert.equal(readFileSync(path.join(pAgy, 'cache', 'antigravity-keyring-unavailable'), 'utf8'), '1');
    assert.equal(readFileSync(hostConvDb, 'utf8'), 'host-conv-sqlite');
    assert.equal(JSON.parse(readFileSync(path.join(pAgy, 'settings.json'), 'utf8')).model, 'Gemini 4 Neon (High)');

    const pAcc2After1 = res1.profiles.find((p) => p.id === 'account-2');
    assert.equal(pAcc2After1.sharedWithProfileId, 'primary');
    assert.equal(pAcc2After1.sharedWithProfileLabel, '主账号');

    // 2. Promote account-3 -> since sub2 is already in account-2, NO redundant backup profile is created and ZERO /usage calls.
    const usageBeforePromote2 = Number(readFileSync(usageCountFile, 'utf8') || 0);
    const res2 = await fetch(`${baseUrl}/_agy/profiles/promote`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-3' }),
    }).then((r) => r.json());

    assert.equal(res2.ok, true);
    assert.equal(res2.refreshMode, 'cached');
    assert.equal(Number(readFileSync(usageCountFile, 'utf8') || 0), usageBeforePromote2);
    assert.equal(res2.backupProfile, null);
    assert.equal(res2.profiles.length, 5);
    assert.equal(res2.usage.accountEmail, 'sub3@example.com');
    assert.equal(res2.usage.groups[0].buckets[0].remaining_fraction, 0.55);
    assert.equal(readFileSync(path.join(pAgy, 'antigravity-oauth-token'), 'utf8'), 'TOK_SUB_3');
    assert.equal(readFileSync(path.join(pAgy, 'cache', 'default_project_id.txt'), 'utf8'), 'proj-sub-3');

    const pAcc2After2 = res2.profiles.find((p) => p.id === 'account-2');
    const pAcc3After2 = res2.profiles.find((p) => p.id === 'account-3');
    assert.equal(pAcc2After2.sharedWithProfileId, null);
    assert.equal(pAcc3After2.sharedWithProfileId, 'primary');

    if (hostTokenBefore && existsSync(hostTokenPath)) {
      const after = statSync(hostTokenPath);
      assert.equal(after.mtimeMs, hostTokenBefore.mtimeMs);
      assert.equal(after.size, hostTokenBefore.size);
    }
  } finally {
    await stopProcess(proc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});

test('end-to-end OAuth submit succeeds without 409, deleteProfile isolates target tasks/logs, and unknown /_agy/* returns 404 JSON', async () => {
  const subDir = mkdtempSync(path.join(tmpdir(), 'agy-oauth-delete-test-'));
  const pHome = path.join(subDir, 'primary-home');
  const profilesDir = path.join(subDir, 'profiles');
  const profilesFile = path.join(subDir, 'profiles.json');
  const cacheFile = path.join(subDir, 'cache.json');
  const historyFile = path.join(subDir, 'history.jsonl');
  const wakeupStateFile = path.join(subDir, 'wakeup-state.json');

  mkdirSync(path.join(pHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(pHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'TOK_PRIMARY', { mode: 0o600 });

  const mockBin = path.join(subDir, 'mock-agy-oauth.mjs');
  writeFileSync(
    mockBin,
    `#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const home = process.env.HOME;
const lfIdx = args.indexOf('--log-file');
const logFile = lfIdx !== -1 ? args[lfIdx + 1] : null;

if (args.includes('acp') && args.includes('--login')) {
  console.log('Open URL: https://accounts.google.com/o/oauth2/auth?client_id=test&state=123');
  const rl = readline.createInterface({ input: process.stdin });
  rl.once('line', (code) => {
    rl.close();
    if (!String(code).trim()) process.exit(1);
    const agyDir = path.join(home, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), 'TOK_OAUTH_OK', { mode: 0o600 });
    if (logFile) writeFileSync(logFile, 'OAuth: authenticated successfully as fresh-oauth@example.com\\n', 'utf8');
    process.exit(0);
  });
} else if (args.includes('Reply with OK.')) {
  await new Promise((r) => setTimeout(r, 2_000));
  console.log(JSON.stringify({ status: 'SUCCESS', conversation_id: '22222222-2222-4222-8222-222222222222' }));
} else if (args.includes('/usage')) {
  const isAccount2 = home.endsWith('account-2');
  const isAccount3 = home.endsWith('account-3');
  if (isAccount3) {
    await new Promise((r) => setTimeout(r, 2_000));
  }
  const email = isAccount2 ? 'fresh-oauth@example.com' : isAccount3 ? 'del@example.com' : 'main@example.com';
  if (logFile) writeFileSync(logFile, 'OAuth: authenticated successfully as ' + email + '\\n', 'utf8');
  console.log(JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        description: 'ok',
        groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.88 }] }],
      },
    },
  }));
} else if (args.includes('/credits')) {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'credits', data: { remaining_credits: 10 } } }));
} else if (args.includes('models')) {
  console.log('gemini-4-hydrogen-low Gemini 4 Hydrogen (Low)');
} else if (args.includes('list')) {
  console.log('Saved conversations: 0 (total 0 B)');
}
`,
    'utf8'
  );
  chmodSync(mockBin, 0o755);

  const up = await createMockPocketBase();
  const port = await allocPort();
  const proc = spawn(process.execPath, [SERVER_PATH], {
    env: {
      PATH: process.env.PATH,
      LISTEN_HOST: '127.0.0.1',
      LISTEN_PORT: String(port),
      UPSTREAM_HOST: '127.0.0.1',
      UPSTREAM_PORT: String(up.address().port),
      AGY_BIN: mockBin,
      PRIMARY_HOME_DIR: pHome,
      PROFILES_DIR: profilesDir,
      PROFILES_FILE: profilesFile,
      CACHE_FILE: cacheFile,
      HISTORY_FILE: historyFile,
      WAKEUP_STATE_FILE: wakeupStateFile,
      POLL_INTERVAL_MS: '600000',
      PROFILE_STAGGER_MS: '0',
      MANUAL_COOLDOWN_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: 'Bearer admin-tok', 'Content-Type': 'application/json' };

  try {
    await waitForProxyReady(proc);

    // 1. Unknown /_agy/* returns 404 JSON locally instead of proxying to upstream.
    const notFoundResp = await fetch(`${baseUrl}/_agy/does-not-exist`, { headers });
    assert.equal(notFoundResp.status, 404);
    assert.deepEqual(await notFoundResp.json(), { ok: false, error: 'Not Found' });

    // 2. End-to-end OAuth login on account-2: start -> submit MUST succeed (HTTP 200, no 409 deadlock!).
    const startResp = await fetch(`${baseUrl}/_agy/auth/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-2' }),
    });
    assert.equal(startResp.status, 200);
    const startData = await startResp.json();
    assert.match(startData.authUrl, /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth/);

    const submitResp = await fetch(`${baseUrl}/_agy/auth/submit`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-2', sessionId: startData.sessionId, code: 'valid-auth-code' }),
    });
    assert.equal(submitResp.status, 200);
    const submitData = await submitResp.json();
    assert.equal(submitData.ok, true);
    assert.equal(submitData.accountEmail, 'fresh-oauth@example.com');
    assert.equal(submitData.usage.status, 'ok');
    assert.equal(submitData.usage.groups[0].buckets[0].remaining_fraction, 0.88);

    // 3. deleteProfile cancels/awaits in-flight task for target profile and removes ONLY target's .runtime logs.
    const created = await fetch(`${baseUrl}/_agy/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: '待删号' }),
    }).then((r) => r.json());
    assert.equal(created.profile.id, 'account-3');
    mkdirSync(path.join(profilesDir, 'account-3', '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(path.join(profilesDir, 'account-3', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'TOK_3', { mode: 0o600 });

    const runtimeDir = path.join(subDir, '.runtime');
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    const siblingLog = path.join(runtimeDir, 'usage-primary-999-keep.log');
    const targetLog = path.join(runtimeDir, 'usage-account-3-999-drop.log');
    writeFileSync(siblingLog, 'keep-me', { mode: 0o600 });
    writeFileSync(targetLog, 'drop-me', { mode: 0o600 });

    const slowRefresh = fetch(`${baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: 'account-3' }),
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 120));

    const delResp = await fetch(`${baseUrl}/_agy/profiles`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ profileId: 'account-3' }),
    });
    assert.equal(delResp.status, 200);
    await slowRefresh;
    assert.equal(existsSync(siblingLog), true, 'Deleting account-3 must NOT delete sibling primary temp logs');
    assert.equal(existsSync(targetLog), false, 'Deleting account-3 should clean account-3 temp logs');
    assert.equal(existsSync(path.join(profilesDir, 'account-3')), false);

    // 4. Deleting a profile while a wakeup ping is in flight cancels wakeup and NEVER resurrects the deleted directory (P2-1).
    const created4 = await fetch(`${baseUrl}/_agy/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ label: '唤醒删号' }),
    }).then((r) => r.json());
    const p4Id = created4.profile.id;
    mkdirSync(path.join(profilesDir, p4Id, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
    writeFileSync(path.join(profilesDir, p4Id, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'TOK_4', { mode: 0o600 });
    await fetch(`${baseUrl}/_agy/refresh`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: p4Id }),
    });
    const slowWake = fetch(`${baseUrl}/_agy/wakeup`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: p4Id, pool: 'gemini' }),
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 120));
    const delWakeResp = await fetch(`${baseUrl}/_agy/profiles`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ profileId: p4Id }),
    });
    assert.equal(delWakeResp.status, 200);
    await slowWake;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(path.join(profilesDir, p4Id)), false, 'Deleted profile directory must not be resurrected by wakeup cleanup');
  } finally {
    await stopProcess(proc);
    await new Promise((r) => up.close(r));
    rmSync(subDir, { recursive: true, force: true });
  }
});
