import { HttpError } from '../config.mjs';
import { asDate, asNumber, textValue } from './adapters/helpers.mjs';

export const MAX_ACCOUNT_PAGES = 20;

function usageCounts(data) {
  return {
    requests: asNumber(data?.requests),
    tokens: asNumber(data?.tokens),
    upstreamErrors: asNumber(data?.upstream_errors),
  };
}

/**
 * Pure read-side adapter layer over Sub2API admin HTTP endpoints.
 * Bounds pagination, normalizes account/group/stats schemas, and delegates
 * platform-specific quota projection to the adapter registry.
 */
export function createGatewayReader({ client, adapters, historyStore, now }) {
  async function readAccounts() {
    const accounts = new Map();
    const message = 'Sub2API 暂时无法读取账号列表';
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      const data = await client.request(`/admin/accounts?page_size=100&page=${page}`, message);
      if (!Array.isArray(data.items) || !Number.isSafeInteger(data.pages) || data.pages < 0) {
        throw new HttpError(502, message);
      }
      if (data.pages > MAX_ACCOUNT_PAGES) {
        throw new HttpError(502, 'Sub2API 账号分页超出安全上限');
      }
      pages = data.pages;
      for (const raw of data.items) {
        if (!Number.isSafeInteger(raw?.id) || raw.id <= 0) continue;
        const adapter = adapters.matchAccount(raw);
        if (!adapter) continue;
        const id = String(raw.id);
        const groups = Array.isArray(raw.groups)
          ? raw.groups
              .filter((g) => g && (g.id !== undefined || g.name))
              .map((g) => ({
                key: g.id !== undefined ? `group:${g.id}` : `platform:${g.platform || adapter.platform}`,
                id: Number.isSafeInteger(g.id) ? String(g.id) : null,
                name: textValue(g.name) || adapter.displayName,
                platform: textValue(g.platform) || adapter.platform,
              }))
          : [];
        accounts.set(id, {
          id,
          platform: adapter.platform,
          platformDisplayName: adapter.displayName,
          type: raw.type,
          name: textValue(raw.name) || `账号 #${id}`,
          plan: textValue(raw.credentials?.plan_type),
          email: textValue(raw.credentials?.email) || textValue(raw.extra?.email),
          status: raw.status,
          errorMessage: textValue(raw.error_message)?.slice(0, 300) || null,
          schedulable: raw.schedulable,
          concurrency: asNumber(raw.concurrency),
          rateLimitUntil: asDate(raw.rate_limit_reset_at),
          overloadUntil: asDate(raw.overload_until),
          pausedUntil: asDate(raw.temp_unschedulable_until),
          expiresAt: asDate(raw.expires_at),
          subscriptionExpiresAt: asDate(raw.credentials?.subscription_expires_at),
          groups,
          ...adapter.normalizeAccount(raw),
        });
      }
    }
    return [...accounts.values()].sort((a, b) => Number(a.id) - Number(b.id));
  }

  async function readQuota(account) {
    const adapter = adapters.get(account.platform);
    if (!adapter) throw new HttpError(501, `暂不支持平台：${account.platform}`);
    const quota = await adapter.fetchQuota(client, account.id);
    historyStore.record(account.id, quota, now());
    return quota;
  }

  async function readToday(accountId) {
    const data = await client.request(
      `/admin/accounts/${accountId}/today-stats`,
      '暂时无法读取今日网关用量'
    );
    return { ...usageCounts(data), standardCost: asNumber(data.standard_cost) };
  }

  async function readTodayBatch(accounts) {
    if (!accounts.length) return new Map();
    const numericIds = accounts
      .map((a) => Number(a.id))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    if (!numericIds.length) return new Map();
    const data = await client.request(
      '/admin/accounts/today-stats/batch',
      '暂时无法批量读取今日网关用量',
      { method: 'POST', body: { account_ids: numericIds } }
    );
    const statsObj = data?.stats && typeof data.stats === 'object' ? data.stats : {};
    const out = new Map();
    for (const [id, entry] of Object.entries(statsObj)) {
      if (entry && typeof entry === 'object') {
        out.set(String(id), { ...usageCounts(entry), standardCost: asNumber(entry.standard_cost) });
      }
    }
    return out;
  }

  async function readModels(accountId) {
    const message = '暂时无法读取账号模型清单';
    const models = await client.request(`/admin/accounts/${accountId}/models`, message);
    if (!Array.isArray(models)) throw new HttpError(502, message);
    return models
      .filter((model) => typeof model?.id === 'string' && model.id)
      .map((model) => ({
        id: model.id,
        name: typeof model.display_name === 'string' ? model.display_name : model.id,
      }));
  }

  async function readHistory(accountId) {
    const message = '暂时无法读取近 14 天网关用量';
    const stats = await client.request(`/admin/accounts/${accountId}/stats?days=13`, message);
    if (!stats.summary || !Array.isArray(stats.history)) throw new HttpError(502, message);
    const summary = stats.summary;
    const history = stats.history
      .filter((day) => typeof day.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day.date))
      .map((day) => ({ date: day.date, ...usageCounts(day), standardCost: asNumber(day.cost) }));
    return {
      history,
      todayDate:
        typeof summary.today?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(summary.today.date)
          ? summary.today.date
          : null,
      totals: {
        requests: asNumber(summary.total_requests),
        tokens: asNumber(summary.total_tokens),
        upstreamErrors: asNumber(summary.total_upstream_errors),
        averageDurationMs: asNumber(summary.avg_duration_ms),
        standardCost: asNumber(summary.total_standard_cost),
      },
      models: Array.isArray(stats.models)
        ? stats.models
            .filter((entry) => typeof entry.model === 'string' && entry.model)
            .map((entry) => {
              const cached = asNumber(entry.cache_read_tokens);
              const fresh = asNumber(entry.input_tokens);
              const cacheWrite = asNumber(entry.cache_creation_tokens);
              const totalInput = (cached ?? 0) + (fresh ?? 0) + (cacheWrite ?? 0);
              return {
                id: entry.model,
                requests: asNumber(entry.requests),
                tokens: asNumber(entry.total_tokens),
                standardCost: asNumber(entry.cost),
                cacheHitRate:
                  cached !== null && fresh !== null && cacheWrite !== null && totalInput > 0
                    ? cached / totalInput
                    : null,
              };
            })
            .sort((a, b) => (b.requests ?? 0) - (a.requests ?? 0))
        : [],
    };
  }

  return {
    readAccounts,
    readQuota,
    readToday,
    readTodayBatch,
    readModels,
    readHistory,
  };
}
