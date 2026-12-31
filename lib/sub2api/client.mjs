import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError, config } from '../config.mjs';
import { gatewayVersion } from '../core/gateway-version.mjs';

const MAX_ERROR_OR_JSON_BYTES = 64 * 1024;
const MAX_SSE_LINE_CHARS = 64 * 1024;

export function extractUpstreamErrorMessage(rawBody) {
  try {
    const parsed = JSON.parse(rawBody);
    if (typeof parsed?.message === 'string' && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed?.error === 'string' && parsed.error.trim()) {
      return parsed.error.trim();
    }
  } catch {
    // Ignore non-JSON error bodies.
  }
  return '';
}

export async function defaultReadSub2ApiKey() {
  if (!process.env.CREDENTIALS_DIRECTORY) {
    throw new HttpError(503, 'Sub2API 额度连接尚未配置');
  }
  const credentialPath = join(process.env.CREDENTIALS_DIRECTORY, 'sub2api-codex.key');
  const key = (await readFile(credentialPath, 'utf8').catch(() => '')).trim();
  if (!key) throw new HttpError(503, 'Sub2API 额度连接尚未配置');
  return key;
}

async function readBoundedText(response, maxBytes = MAX_ERROR_OR_JSON_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const txt = await response.text().catch(() => '');
    return txt.slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (bytes >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    out += decoder.decode();
    return out.slice(0, maxBytes);
  } catch {
    await reader.cancel().catch(() => {});
    return out;
  }
}

/**
 * Incrementally parses SSE events from `response.body`, immediately discarding
 * every content/delta chunk so model reply text never accumulates in memory.
 */
async function consumeTestSseStream(response) {
  let completed = false;
  let failedMsg = null;

  const inspectLine = (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('data:')) return;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]' || !payloadStr.startsWith('{')) return;
    let evt;
    try {
      evt = JSON.parse(payloadStr);
    } catch {
      return;
    }
    if (evt?.type === 'test_complete') {
      if (evt.success === true) completed = true;
      else failedMsg = String(evt.error || evt.message || '账号测试失败');
    } else if (evt?.type === 'error') {
      failedMsg = String(evt.error || evt.message || '账号测试失败');
    }
  };

  if (!response?.body || typeof response.body.getReader !== 'function') {
    const raw = await response.text().catch(() => '');
    for (const line of raw.split(/\r?\n/)) {
      inspectLine(line);
      if (completed || failedMsg) break;
    }
    return { completed, failedMsg, timedOut: false };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let timedOut = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        if (line.length <= MAX_SSE_LINE_CHARS) inspectLine(line);
        if (completed || failedMsg) {
          await reader.cancel().catch(() => {});
          return { completed, failedMsg, timedOut: false };
        }
      }
      // Drop oversized single lines (e.g. giant base64/text delta) immediately without retaining them.
      if (buffer.length > MAX_SSE_LINE_CHARS) {
        buffer = '';
      }
    }
    buffer += decoder.decode();
    if (buffer && buffer.length <= MAX_SSE_LINE_CHARS) inspectLine(buffer);
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') timedOut = true;
    await reader.cancel().catch(() => {});
  }
  return { completed, failedMsg, timedOut };
}

/**
 * HTTP/SSE client for Sub2API admin APIs.
 * Never persists, buffers, or returns model reply content from `/test` calls.
 */
export class Sub2ApiClient {
  #baseUrl;
  #readKey;
  #fetchImpl;
  #defaultTimeoutMs;
  #testTimeoutMs;

  constructor({
    baseUrl = config.sub2apiUrl,
    readKey = defaultReadSub2ApiKey,
    fetchImpl = (...args) => globalThis.fetch(...args),
    defaultTimeoutMs = 12_000,
    testTimeoutMs = 45_000,
  } = {}) {
    this.#baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.#readKey = readKey;
    this.#fetchImpl = fetchImpl;
    this.#defaultTimeoutMs = defaultTimeoutMs;
    this.#testTimeoutMs = testTimeoutMs;
  }

  async request(path, unavailableMessage, { method = 'GET', body, timeoutMs = this.#defaultTimeoutMs } = {}) {
    const key = await this.#readKey();
    try {
      const response = await this.#fetchImpl(this.#baseUrl + path, {
        method,
        headers: {
          'x-api-key': key,
          Accept: 'application/json',
          ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        const err = new HttpError(502, 'Sub2API 额度凭据失效或权限不足');
        err.upstreamStatus = response.status;
        throw err;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const err = new HttpError(502, unavailableMessage);
        err.upstreamStatus = response.status;
        throw err;
      }
      const { code, data } = await response.json();
      if (code !== 0 || !data) throw new HttpError(502, unavailableMessage);
      return data;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, unavailableMessage);
    }
  }

  // Public settings reports the running version without an admin key or
  // an upstream release check. Discard every other field at this boundary.
  async readVersion(signal) {
    const response = await this.#fetchImpl(`${this.#baseUrl}/settings/public`, {
      headers: { Accept: 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new HttpError(502, '无法读取 Sub2API 版本');
    }
    const body = JSON.parse(await readBoundedText(response));
    return body?.code === 0 ? gatewayVersion(body.data?.version) : null;
  }

  async testAccount(accountId, modelId = null) {
    const key = await this.#readKey();
    const unavailableMessage = 'Sub2API 无法触发该账号请求';

    let response;
    try {
      response = await this.#fetchImpl(`${this.#baseUrl}/admin/accounts/${accountId}/test`, {
        method: 'POST',
        headers: {
          'x-api-key': key,
          Accept: 'text/event-stream, application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(modelId ? { model_id: modelId } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#testTimeoutMs),
      });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw new HttpError(502, 'Sub2API 账号测试请求超时');
      }
      throw new HttpError(502, unavailableMessage);
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();

    if (!response.ok) {
      const rawBody = await readBoundedText(response);
      if (response.status === 401) {
        const upstreamMsg = extractUpstreamErrorMessage(rawBody);
        throw new HttpError(
          502,
          (upstreamMsg
            ? `Sub2API 凭据未通过认证：${upstreamMsg}`
            : 'Sub2API 额度凭据失效或未通过认证'
          ).slice(0, 240)
        );
      }
      if (response.status === 403) {
        const upstreamMsg = extractUpstreamErrorMessage(rawBody);
        throw new HttpError(
          502,
          (upstreamMsg
            ? `Sub2API 密钥权限不足（需 Full Access 管理密钥）：${upstreamMsg}`
            : 'Sub2API 密钥权限不足（受限密钥无权调用账号测试接口，需 Full Access 管理密钥）'
          ).slice(0, 240)
        );
      }
      const errMsg = extractUpstreamErrorMessage(rawBody) || unavailableMessage;
      throw new HttpError(
        response.status >= 400 && response.status < 500 ? response.status : 502,
        errMsg
      );
    }

    if (contentType.includes('application/json')) {
      const rawBody = await readBoundedText(response);
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        throw new HttpError(502, unavailableMessage);
      }
      if (parsed?.code !== 0) {
        throw new HttpError(
          502,
          String(parsed?.message || parsed?.error || unavailableMessage).slice(0, 240)
        );
      }
      return { ok: true };
    }

    const { completed, failedMsg, timedOut } = await consumeTestSseStream(response);
    if (failedMsg) throw new HttpError(502, failedMsg.slice(0, 240));
    if (completed) return { ok: true };
    if (timedOut) throw new HttpError(502, 'Sub2API 账号测试响应超时');
    throw new HttpError(502, '账号测试响应提前中断，未收到完成确认');
  }
}
