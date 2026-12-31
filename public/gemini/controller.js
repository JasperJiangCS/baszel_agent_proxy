import { apiRequest } from '../api.js';
import { createGatewayVersion } from '../ui/gateway-version.js';
import { readSelection, saveSelection } from '../ui/selection.js';

const GEMINI_SELECTION = 'agy_selected_gemini_account';
const POLL_MS = 55_000;
const BASE = '/_agy/gemini/';

export function createGeminiController({ render, isDetail, isVisible, onUnauthorized, request = apiRequest, now = Date.now }) {
  let session = null;

  function syncToken(token) {
    if (token === (session?.token ?? null)) return false;
    session?.lifetime.abort();
    session = token ? {
      token, lifetime: new AbortController(), data: null, stats: null, accountId: readSelection(GEMINI_SELECTION),
      busy: null, statsLoading: false, lastFetch: null, lastStats: null,
      error: '', statsError: '', message: '', confirm: null, modelsClosed: false,
    } : null;
    if (session) {
      session.gateway = createGatewayVersion({
        path: BASE + 'version', signal: session.lifetime.signal, request, now,
        onUnauthorized: () => onUnauthorized(token),
        onChange: () => { if (isVisible()) render(); },
      });
    }
    return true;
  }

  function call(s, path, body) {
    return request(BASE + path, {
      method: body ? 'POST' : 'GET', body, signal: s.lifetime.signal,
      timeoutMs: path === 'test' ? 120_000 : path === 'refresh' ? 75_000 : 30_000,
      onUnauthorized: () => { if (session === s) onUnauthorized(s.token); },
    });
  }

  function fail(s, err) {
    if (err.statusCode === 403) {
      s.lifetime.abort();
      s.data = { disabled: true };
      s.stats = s.confirm = null;
    }
    return err.name === 'TimeoutError' ? '请求超时，请稍后核对结果' : err.message;
  }

  async function fetchGateway(s) {
    if (s.statsLoading) return;
    if (!isDetail()) return s.gateway.load();
    if (s.lastStats !== null && now() - s.lastStats < POLL_MS) return;
    s.statsLoading = true;
    try {
      const stats = await call(s, 'gateway');
      if (s !== session || s.lifetime.signal.aborted) return;
      if (!Array.isArray(stats?.recent)) throw new Error('网关统计不完整');
      s.stats = stats;
      s.statsError = s.stats.error;
      if (!s.statsError && stats.version) s.gateway.remember(stats.version);
    } catch (err) {
      s.statsError = fail(s, err);
    } finally {
      s.lastStats = now();
      s.statsLoading = false;
      if (session === s && isVisible()) render();
    }
  }

  function apply(s, data) {
    if (data?.disabled !== true && !(data?.error && !data.accounts) &&
        (!Array.isArray(data?.accounts) || data.accounts.some(a =>
          typeof a?.label !== 'string' || !Array.isArray(a.rows) || !Array.isArray(a.models)))) {
      throw new Error('Gemini 账号数据不完整，请刷新');
    }
    if (data?.error && !data.accounts && s.data?.accounts) {
      s.error = `${data.error}，显示上次快照`;
      return;
    }
    s.data = data;
    const accounts = data.accounts ?? [];
    if (!accounts.some(a => a.id === s.accountId)) {
      s.accountId = (accounts.find(a => a.status === 'ready') ?? accounts[0])?.id ?? null;
      s.confirm = null;
    }
    s.error = data.error && data.accounts ? `${data.error}，显示上次快照` : data.error || '';
    s.lastFetch = now();
  }

  async function fetchUsage() {
    const s = session;
    if (!s || !isVisible() || s.data?.disabled) return;
    if (s.data?.accounts) void fetchGateway(s);
    if (s.busy || (s.lastFetch !== null && now() - s.lastFetch < POLL_MS)) return;
    s.busy = 'read';
    s.lastFetch = now();
    try {
      const data = await call(s, 'usage');
      if (s !== session || s.lifetime.signal.aborted) return;
      apply(s, data);
      s.message = '';
      if (s.data.accounts && isVisible()) void fetchGateway(s);
      if (data.autoRefreshDue && isVisible() && !s.confirm) {
        s.busy = null;
        return refresh({ trigger: 'auto' });
      }
    } catch (err) {
      s.error = fail(s, err);
    } finally {
      if (s.busy === 'read') s.busy = null;
      if (s === session && !s.busy) render();
    }
  }

  async function refresh(body) {
    const s = session;
    if (!s || s.busy) return;
    s.busy = body.accountId ? `single:${body.accountId}` : 'bulk';
    s.confirm = null;
    s.message = '';
    render();
    try {
      const data = await call(s, 'refresh', body);
      if (s !== session || s.lifetime.signal.aborted) return;
      apply(s, data);
      if (body.trigger === 'manual' && data.accounts && isVisible()) void fetchGateway(s);
      const j = data.job;
      if (j?.status === 'running') s.message = '网关还在查询，将在下次同步时更新';
      else if (j?.status === 'cancelled') s.error = '用量查询已取消';
      else if (j && (j.failed || j.missing || j.skipped)) {
        s.message = `更新 ${j.updated} · 失败 ${j.failed} · 无新数据 ${j.missing} · 跳过 ${j.skipped}`;
      } else if (!data.error && body.trigger !== 'auto') {
        s.message = j ? `已更新 ${j.updated} 个账号` : body.accountId === s.accountId ? '已查询此账号用量' : '';
      }
    } catch (err) {
      s.error = fail(s, err);
      s.lastFetch = now();
    } finally {
      s.busy = null;
      if (s === session) render();
    }
  }

  async function test(s, model) {
    if (!isDetail() || s.busy || s.confirm !== model) return;
    const id = s.accountId;
    s.busy = `test:${id}`;
    s.confirm = null;
    s.message = '';
    render();
    try {
      await call(s, 'test', { accountId: id, model, confirmed: true });
      s.testResult = { id, model, text: '测试成功', success: true };
    } catch (err) {
      s.testResult = { id, model, text: fail(s, err), success: false };
    } finally {
      s.busy = null;
      s.lastFetch = s.lastStats = null;
      if (session === s) {
        render();
        void fetchUsage();
      }
    }
  }

  function select(id) {
    if (!session?.data?.accounts?.some(a => a.id === id)) return;
    session.accountId = id;
    saveSelection(GEMINI_SELECTION, id);
    session.confirm = null;
    session.message = '';
    render();
  }

  function handleAction(action, value) {
    const s = session;
    if (!s || !action?.startsWith('gemini-')) return false;
    if (action === 'gemini-all') void refresh({ trigger: 'manual' });
    if (action === 'gemini-single' && value === s.accountId) void refresh({ accountId: value });
    if (action === 'gemini-select') select(value);
    if (action === 'gemini-models') {
      s.modelsClosed = !s.modelsClosed;
      s.confirm = null;
      render();
    }
    if (action === 'gemini-try' || action === 'gemini-cancel') {
      s.confirm = action === 'gemini-try' ? value : null;
      render();
    }
    if (action === 'gemini-test') void test(s, value);
    return true;
  }

  function leaveDetail() {
    if (session) session.confirm = null;
  }

  return { syncToken, getSession: () => session, fetchUsage, handleAction, leaveDetail };
}
