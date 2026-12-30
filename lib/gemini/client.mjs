import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError } from '../config.mjs';

const MESSAGES = new Map([
  ['ACCOUNT_NOT_FOUND', '账号已移除，请刷新列表'],
  ['ACCOUNT_LOGIN_REQUIRED', '请在控制台重新登录此账号'],
  ['ACCOUNT_BUSY', '账号正在处理请求，请稍后再试'],
  ['QUOTA_REFRESH_THROTTLED', '30 秒内已经查过额度，请稍后再试'],
  ['QUOTA_RATE_LIMITED', 'Google 暂时限制了额度查询'],
  ['QUOTA_AUTH_REJECTED', 'Google 拒绝了用量查询，不代表模型不可用'],
  ['ACCOUNT_ROUTING_EXCLUDED', '路由策略未允许该账号'],
  ['MODEL_DOWNGRADE_REJECTED', '实际返回的模型降级，网关已拒绝结果'],
  ['TOOL_SIZE_LIMIT', '工具调用超过网关大小限制'],
]);

export async function readPassword() {
  const dir = process.env.CREDENTIALS_DIRECTORY;
  if (!dir) return '';
  return (await readFile(join(dir, 'gemini-app2api.password'), 'utf8').catch(() => '')).trimEnd();
}

async function boundedJson(response, limit) {
  if (!response.body) return {};
  const chunks = [];
  let bytes = 0;
  // Breaking the iterator also cancels the response stream on overflow.
  for await (const part of response.body) {
    bytes += part.byteLength;
    if (bytes > limit) throw new HttpError(502, 'Gemini 控制台响应过大');
    chunks.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) ?? {};
  } catch {
    throw new HttpError(502, 'Gemini 控制台返回了无效数据');
  }
}

// The credential target is deployment config, never the browser jump link or
// a request parameter. Require an exact origin (no path, userinfo or query).
function trustedOrigin(value) {
  try {
    const url = new URL(value);
    if (url.origin !== value) return false;
    if (url.protocol === 'http:') return url.hostname === '127.0.0.1' && !!url.port;
    return url.protocol === 'https:' && /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(url.hostname);
  } catch {
    return false;
  }
}

// Never forward the browser's Bearer token or cookies. Password, cookie and CSRF
// are scoped to one configured origin and never leave this client.
export function createGeminiClient({ baseUrl, password = readPassword, fetchImpl = fetch }) {
  const lifetime = new AbortController();
  let session = null;
  let pendingLogin = null;

  async function send(path, auth, body, timeout, signal = lifetime.signal) {
    const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip', Origin: baseUrl };
    if (auth) headers.Cookie = auth.cookie;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (auth) headers['X-CSRF-Token'] = auth.csrf;
    }
    try {
      const response = await fetchImpl(`${baseUrl}/admin/api/${path}`, {
        method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error',
        body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
      const limit = !response.ok || path.endsWith('/test') ? 64 * 1024 : 2 * 1024 * 1024;
      const data = await boundedJson(response, limit);
      if (response.ok) return { data, headers: response.headers };
      const code = data?.error?.code;
      if (path === 'login') throw new HttpError(502, 'Gemini 控制台登录失败，请检查凭据或登录频率');
      if (response.status === 401 && code === 'ADMIN_LOGIN_REQUIRED') return null;
      throw new HttpError(response.status === 429 ? 429 : 502,
        MESSAGES.get(code) || `Gemini 控制台请求失败（HTTP ${response.status}）`);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err.name === 'TimeoutError') throw new HttpError(504, 'Gemini 请求超时，请先刷新核对结果');
      throw new HttpError(502, '无法连接 Gemini 控制台，请检查隧道或 Tailscale');
    }
  }

  async function login() {
    if (!trustedOrigin(baseUrl)) {
      throw new HttpError(503, 'Gemini 管理接口须指向本机隧道或 Tailscale HTTPS 服务');
    }
    const secret = await password();
    if (!secret) throw new HttpError(503, '未配置 Gemini 控制台凭据');
    const { data, headers } = await send('login', null, { password: secret }, 8000);
    const cookie = headers.getSetCookie().find(v => v.startsWith('gateway_admin='))?.split(';')[0];
    if (!cookie || typeof data.csrf !== 'string' || !data.csrf) {
      throw new HttpError(502, 'Gemini 控制台登录响应无效');
    }
    lifetime.signal.throwIfAborted();
    session = { cookie, csrf: data.csrf };
    return session;
  }

  async function request(path, body, timeout = 10_000) {
    for (let i = 0; i < 2; i++) {
      lifetime.signal.throwIfAborted();
      const auth = session ?? await (pendingLogin ??= login().finally(() => { pendingLogin = null; }));
      const result = await send(path, auth, body, timeout);
      if (result) return result.data;
      // Retry only explicit login rejection, never an ambiguous write failure.
      if (session === auth) session = null;
    }
    throw new HttpError(502, 'Gemini 控制台会话已失效');
  }

  async function dispose() {
    lifetime.abort();
    const auth = session;
    session = null;
    if (auth) await send('logout', auth, {}, 1200, AbortSignal.timeout(1200)).catch(() => {});
  }
  return { request, dispose };
}
