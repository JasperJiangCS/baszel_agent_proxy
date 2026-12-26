import { asDate, clampPercent, textValue } from './helpers.mjs';

function scoreAntigravityModel(model) {
  const text = `${model?.id || ''} ${model?.name || ''}`.toLowerCase();
  let score = 40;
  if (text.includes('hydrogen') || text.includes('flash-lite') || text.includes('lite')) score = 0;
  else if (text.includes('flash')) score = 10;
  else if (text.includes('haiku') || text.includes('mini')) score = 15;
  else if (text.includes('carbon') || text.includes('sonnet')) score = 25;
  else if (text.includes('helium') || text.includes('pro')) score = 35;
  if (text.includes('thinking') || text.includes('opus') || text.includes('high')) score += 20;
  return score;
}

const CLAUDE_GPT_POOL_RE = /claude|gpt|3p|anthropic|third/i;
const GEMINI_POOL_RE = /gemini|google/i;
const CLAUDE_GPT_MODEL_RE = /claude|gpt|sonnet|haiku|opus|anthropic/i;
const GEMINI_MODEL_RE = /gemini|hydrogen|carbon|helium|neon|flash|orchestrator/i;

function matchesAntigravityPool(model, poolKey) {
  if (!poolKey) return true;
  const pool = String(poolKey).trim().toLowerCase();
  if (!pool) return true;
  const text = `${model?.id || ''} ${model?.name || ''}`.toLowerCase();
  if (CLAUDE_GPT_POOL_RE.test(pool)) {
    return CLAUDE_GPT_MODEL_RE.test(text);
  }
  if (GEMINI_POOL_RE.test(pool)) {
    return GEMINI_MODEL_RE.test(text) && !CLAUDE_GPT_MODEL_RE.test(text);
  }
  const tokens = pool.split(/[-_:/\s]+/).filter((tok) => tok.length >= 2);
  return tokens.length > 0 && tokens.some((tok) => text.includes(tok));
}

export function selectLightestAntigravityModel(models = [], poolKey = null) {
  const list = Array.isArray(models)
    ? models.filter(
        (m) =>
          m &&
          typeof m.id === 'string' &&
          m.id.trim() &&
          !/image|audio|video|embed/i.test(`${m.id} ${m.name || ''}`) &&
          matchesAntigravityPool(m, poolKey)
      )
    : [];
  if (list.length === 0) return null;
  return list.slice().sort((a, b) => scoreAntigravityModel(a) - scoreAntigravityModel(b))[0].id;
}

/**
 * Antigravity OAuth adapter for Sub2API.
 * Reads `/admin/accounts/:id/usage` and immediately discards the large
 * `antigravity_quota_details` and per-model `antigravity_quota` blobs.
 */
export function createAntigravityAdapter() {
  return {
    platform: 'antigravity',
    displayName: 'Antigravity',
    quotaLayout: 'grouped',
    creditLabel: 'AI Credits',
    supportsReset: false,
    supportsWakeup: true,
    supportsExternalSuppression: true,
    primaryWeeklyWindowId: 'gemini:7d',
    formatPlanLabel(plan) {
      return plan ? `Antigravity ${String(plan).toUpperCase()}` : '';
    },
    matchesAccount(account) {
      return account?.platform === 'antigravity' && account?.type === 'oauth';
    },
    normalizeAccount() {
      return { weeklyUsed: null, weeklyResetAt: null, weeklyUpdatedAt: null };
    },
    async fetchQuota(client, accountId) {
      const raw = await client.request(
        `/admin/accounts/${accountId}/usage`,
        'Sub2API 暂时无法读取此账号的 Antigravity 额度'
      );

      // Explicitly project only needed fields; drop ~42-68 KB `antigravity_quota_details` immediately.
      const updatedAt = asDate(raw.updated_at);
      const plan = textValue(raw.subscription_tier);
      const aiCredits = Array.isArray(raw.ai_credits)
        ? raw.ai_credits
            .filter((item) => item && typeof item === 'object')
            .map((item) => ({
              creditType: textValue(item.credit_type) || 'AI_CREDITS',
              minimumBalance: Number.isFinite(item.minimum_balance) ? item.minimum_balance : null,
            }))
        : [];

      const rawGroups = Array.isArray(raw.antigravity_quota_groups) ? raw.antigravity_quota_groups : [];
      const quotaGroups = [];
      const windows = [];

      for (const group of rawGroups) {
        const key = textValue(group?.key) || 'default';
        const name = textValue(group?.name) || key;
        const description = textValue(group?.description) || '';
        const groupWindows = (Array.isArray(group?.windows) ? group.windows : [])
          .map((w) => {
            const rawWin = String(w?.window || '').toLowerCase();
            const isWeekly = rawWin === 'weekly' || rawWin === '7d';
            const suffix = isWeekly ? '7d' : '5h';
            return {
              id: `${key}:${suffix}`,
              label: isWeekly ? '每周额度' : '5 小时额度',
              poolKey: key,
              poolName: name,
              isWeekly,
              usedPercent: clampPercent(w?.utilization),
              resetAt: asDate(w?.resets_at),
            };
          })
          .sort((a, b) => Number(a.isWeekly) - Number(b.isWeekly));

        quotaGroups.push({ key, name, description, windows: groupWindows });
        windows.push(...groupWindows);
      }

      return {
        platform: 'antigravity',
        fetchedAt: updatedAt,
        email: null,
        plan,
        rateLimitAllowed: null,
        credits: null,
        aiCredits,
        resetCredits: null,
        quotaGroups,
        windows,
      };
    },
    resetQuota: null,
    selectWakeupModel: selectLightestAntigravityModel,
    doubleFullPairs(windows) {
      const byPool = new Map();
      for (const w of windows) {
        const key = w.poolKey || 'default';
        if (!byPool.has(key)) byPool.set(key, {});
        if (w.isWeekly) byPool.get(key).weekly = w;
        else byPool.get(key).fiveHour = w;
      }
      const pairs = [];
      for (const [poolKey, pair] of byPool.entries()) {
        if (pair.fiveHour && pair.weekly) pairs.push({ poolKey, ...pair });
      }
      return pairs;
    },
  };
}
