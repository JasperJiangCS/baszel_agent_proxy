import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HttpError, config } from '../config.mjs';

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

/**
 * HTTP/SSE client for Sub2API admin APIs.
 * Never persists or returns model reply content from `/test` calls.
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
        const err = new HttpError(502, 'Sub2API 额度凭据失效或权限不足');
        err.upstreamStatus = response.status;
        throw err;
      }
      if (!response.ok) {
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
      throw new HttpError(502, unavailableMessage);
    }

    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    const rawBody = await response.text().catch(() => '');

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
    if (!response.ok) {
      const errMsg = extractUpstreamErrorMessage(rawBody) || unavailableMessage;
      throw new HttpError(
        response.status >= 400 && response.status < 500 ? response.status : 502,
        errMsg
      );
    }

    if (
      contentType.includes('application/json') ||
      (rawBody.trim().startsWith('{') && !rawBody.includes('data:'))
    ) {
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

    // Parse SSE stream strictly discarding any text/content chunks so model replies never leak.
    let completed = false;
    let failedMsg = null;
    for (const line of rawBody.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payloadStr = trimmed.slice(5).trim();
      if (!payloadStr || payloadStr === '[DONE]' || !payloadStr.startsWith('{')) continue;
      let evt;
      try {
        evt = JSON.parse(payloadStr);
      } catch {
        continue;
      }
      if (evt?.type === 'test_complete') {
        if (evt.success === true) completed = true;
        else failedMsg = String(evt.error || evt.message || '账号测试失败');
      } else if (evt?.type === 'error') {
        failedMsg = String(evt.error || evt.message || '账号测试失败');
      }
    }

    if (failedMsg) throw new HttpError(502, failedMsg.slice(0, 240));
    if (!completed) throw new HttpError(502, '账号测试响应提前中断，未收到完成确认');
    return { ok: true };
  }
}
