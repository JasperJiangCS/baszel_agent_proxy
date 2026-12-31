import { setTimeout as delay } from 'node:timers/promises';
import { HttpError } from '../config.mjs';
import { CacheCell } from '../core/cache-cell.mjs';
import { createVersionCache, gatewayVersion } from '../core/gateway-version.mjs';
import { accountSnapshot, gatewaySnapshot } from './snapshot.mjs';

const AUTO_MS = 300_000;
const COOLDOWN_MS = 30_000;

function consoleUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
        !/^(localhost\.?|127\..*|\[::1\]|0\.0\.0\.0)$/i.test(url.hostname)) return url.href;
  } catch { /* The jump link is optional. */ }
  return null;
}

function jobSummary(job) {
  if (!['running', 'completed', 'cancelled'].includes(job?.status) ||
      typeof job.id !== 'string' || !/^[\w-]{1,100}$/.test(job.id)) {
    throw new HttpError(502, '无法识别 Gemini 用量任务，请稍后核对');
  }
  const counts = {};
  for (const key of ['updated', 'failed', 'missing', 'skipped']) {
    counts[key] = Number.isSafeInteger(job[key]) ? job[key] : 0;
  }
  return { status: job.status, ...counts };
}

export function createGeminiService({ client, adminUrl, now = Date.now, wait = delay }) {
  const lifetime = new AbortController();
  const list = new CacheCell('无法读取 Gemini 账号');
  const gateway = new CacheCell('无法读取 Gemini 网关统计');
  const version = createVersionCache(async () => {
    // The accounts response has no version. Keep the full request log out of
    // overview polling and discard all diagnostic fields except the release.
    const result = await client.request('diagnostics', undefined, 6500);
    return gatewayVersion(result?.version);
  }, now);
  const link = consoleUrl(adminUrl);
  let active = null;
  let nextAuto = 0;
  let nextBulk = 0;
  let nextTest = 0;
  const nextSingle = new Map();

  async function usage({ retry = false } = {}) {
    await list.load(async () => {
      const result = accountSnapshot(await client.request('accounts'), now());
      for (const id of nextSingle.keys()) {
        if (!result.accounts.some(a => a.id === id)) nextSingle.delete(id);
      }
      return result;
    }, { now, ttlMs: 45_000, force: retry && Boolean(list.error) });
    const due = !list.error && now() >= nextAuto && list.data?.accounts.some(a =>
      a.canRefresh && now() - Math.max(a.observedAt ?? 0, a.lastAttemptAt ?? 0) >= AUTO_MS);
    return {
      adminUrl: link, ...list.data, error: list.error?.message ?? null,
      autoRefreshDue: Boolean(due),
    };
  }

  async function stats() {
    await gateway.load(async () => gatewaySnapshot(await client.request('overview', undefined, 15_000), now()),
      { now, ttlMs: 55_000 });
    if (!gateway.data && gateway.error) throw gateway.error;
    if (!gateway.error && gateway.data) version.remember(gateway.data.version, gateway.data.fetchedAt);
    return { ...gateway.data, error: gateway.error?.message ?? null };
  }

  // At most one upstream operation across tabs. Reads still use the last good
  // snapshot. Identical quota requests join; model tests are never replayed.
  function run(key, fn) {
    if (active) {
      if (key !== 'test' && active.key === key) return active.promise;
      throw new HttpError(409, '正在查询用量或测试模型，请稍后再试');
    }
    const promise = Promise.resolve().then(fn).finally(() => { active = null; });
    active = { key, promise };
    return promise;
  }

  async function bulk(trigger) {
    nextAuto = now() + AUTO_MS;
    nextBulk = now() + COOLDOWN_MS;
    let { job } = await client.request('accounts/quota-refresh', { trigger });
    let summary = jobSummary(job);
    const deadline = now() + 20_000;
    const path = `accounts/quota-refresh/${encodeURIComponent(job.id)}`;
    for (let i = 0; summary.status === 'running' && i < 10 && now() < deadline; i++) {
      await wait(i < 2 ? 1500 : 2500, undefined, { signal: lifetime.signal });
      ({ job } = await client.request(path));
      summary = jobSummary(job);
    }
    return summary;
  }

  async function refresh(body) {
    const id = body?.accountId;
    const trigger = body?.trigger;
    if (!(typeof id === 'string' && id && trigger === undefined) &&
        !(id === undefined && ['manual', 'auto'].includes(trigger))) {
      throw new HttpError(400, '请指定账号或刷新类型');
    }
    return run(id ? `quota:${id}` : 'bulk', async () => {
      const snapshot = await usage({ retry: true });
      if (snapshot.error) throw new HttpError(502, snapshot.error);
      if (trigger === 'auto' && !snapshot.autoRefreshDue) return snapshot;
      const account = id && snapshot.accounts.find(a => a.id === id);
      if (id && !account) throw new HttpError(404, '账号已移除，请刷新列表');
      if (account && !account.canRefresh) throw new HttpError(409, '请先启用或重新登录账号');
      const remaining = Math.max(nextBulk, nextSingle.get(id) ?? 0) - now();
      if (remaining > 0) throw new HttpError(429, `刚刚查过额度，请 ${Math.ceil(remaining / 1000)} 秒后重试`);
      let job;
      try {
        if (id) {
          nextSingle.set(id, now() + COOLDOWN_MS);
          await client.request(`accounts/${encodeURIComponent(id)}/quota`, {}, 30_000);
        } else {
          job = await bulk(trigger);
        }
      } finally {
        list.invalidate();
      }
      return { ...await usage(), job };
    });
  }

  async function testModel(body) {
    if (body?.confirmed !== true || typeof body.model !== 'string' || typeof body.accountId !== 'string') {
      throw new HttpError(400, '需要确认账号和测试模型');
    }
    return run('test', async () => {
      if (now() < nextTest) throw new HttpError(429, '模型测试间隔为 30 秒');
      const snapshot = await usage({ retry: true });
      if (snapshot.error) throw new HttpError(502, snapshot.error);
      const account = snapshot.accounts.find(a => a.id === body.accountId);
      const model = account?.models.find(m => m.id === body.model);
      if (!model?.canTest) throw new HttpError(409, '该账号或模型当前不可测试，请刷新状态');
      nextTest = now() + COOLDOWN_MS;
      try {
        const result = await client.request(`accounts/${encodeURIComponent(account.id)}/test`, { model: model.id }, 90_000);
        const content = result?.choices?.[0]?.message?.content;
        if (result?.model !== model.id || typeof content !== 'string' || !content.trim()) {
          throw new HttpError(502, '未收到该模型的有效回复');
        }
        return { ok: true, testedAt: now() };
      } finally {
        list.invalidate();
        gateway.invalidate();
      }
    });
  }

  function dispose() {
    lifetime.abort();
    list.clearData();
    gateway.clearData();
    version.clear();
    return client.dispose();
  }
  return { usage, stats, getVersion: version.getVersion, refresh, testModel, dispose };
}
