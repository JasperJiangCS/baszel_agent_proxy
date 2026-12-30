import { asDate, asNumber, clampPercent, fromEpochSeconds, textValue } from './helpers.mjs';

const OPENAI_WINDOWS = [
  { id: '5h', label: '5 小时额度', seconds: 5 * 60 * 60, isWeekly: false },
  { id: '7d', label: '7 天额度', seconds: 7 * 24 * 60 * 60, isWeekly: true },
];

const PLAN_NAMES = {
  plus: 'Plus',
  pro: 'Pro',
  free: 'Free',
  team: 'Team',
  business: 'Business',
  enterprise: 'Enterprise',
  edu: 'Edu',
  go: 'Go',
};

const NON_STANDARD_CODEX_MODEL_RE =
  /(?:^|[-_\s])(?:image|audio|video|realtime|tts|stt|transcribe|embed(?:ding)?|moderation|search|research|review|spark|whisper|dall-?e|sora)(?:$|[-_\s\d])/;

function isStandardCodexTextModel(model) {
  const id = typeof model?.id === 'string' ? model.id.trim().toLowerCase() : '';
  if (!id) return false;
  const name = typeof model?.name === 'string' ? model.name.trim().toLowerCase() : '';
  return !NON_STANDARD_CODEX_MODEL_RE.test(id) && !NON_STANDARD_CODEX_MODEL_RE.test(name);
}

function scoreCodexModel(model) {
  const text = `${model?.id || ''} ${model?.name || ''}`.toLowerCase();
  let score = 40;
  if (text.includes('nano')) score = 0;
  else if (text.includes('mini')) score = 10;
  else if (text.includes('codex')) score = 20;
  else if (text.includes('gpt')) score = 30;
  if (/\b(?:pro|max)\b|-pro|-max/.test(text)) score += 50;
  return score;
}

export function selectLightestCodexModel(models = [], poolKey = null) {
  if (poolKey && String(poolKey).toLowerCase() !== 'openai') return null;
  const list = Array.isArray(models)
    ? models.filter((m) => m && typeof m.id === 'string' && m.id.trim() && isStandardCodexTextModel(m))
    : [];
  if (list.length === 0) return null;
  return list.slice().sort((a, b) => scoreCodexModel(a) - scoreCodexModel(b))[0].id;
}

export function createOpenAiAdapter() {
  return {
    platform: 'openai',
    displayName: 'OpenAI',
    quotaLayout: 'flat',
    creditLabel: 'OpenAI Credits',
    supportsReset: true,
    supportsWakeup: true,
    supportsExternalSuppression: false,
    primaryWeeklyWindowId: '7d',
    formatPlanLabel(plan) {
      if (!plan) return '';
      return `ChatGPT ${Object.hasOwn(PLAN_NAMES, plan) ? PLAN_NAMES[plan] : plan}`;
    },
    matchesAccount(account) {
      return account?.platform === 'openai' && account?.type === 'oauth';
    },
    normalizeAccount(account) {
      return {
        weeklyUsed: asNumber(account.extra?.codex_7d_used_percent),
        weeklyResetAt: asDate(account.extra?.codex_7d_reset_at),
        weeklyUpdatedAt: asDate(account.extra?.codex_usage_updated_at),
      };
    },
    async fetchQuota(client, accountId) {
      const data = await client.request(
        `/admin/openai/accounts/${accountId}/quota`,
        'Sub2API 暂时无法读取此账号的 OpenAI 额度'
      );
      const limits = [data.rate_limit?.primary_window, data.rate_limit?.secondary_window];
      const windows = OPENAI_WINDOWS.map(({ id, label, seconds, isWeekly }) => {
        const win = limits.find((limit) => limit?.limit_window_seconds === seconds);
        return {
          id,
          label,
          poolKey: 'openai',
          poolName: 'OpenAI Codex',
          isWeekly,
          usedPercent: clampPercent(win?.used_percent),
          resetAt: fromEpochSeconds(win?.reset_at),
        };
      });

      return {
        platform: 'openai',
        fetchedAt: fromEpochSeconds(data.fetched_at),
        email: textValue(data.email),
        plan: textValue(data.plan_type),
        rateLimitAllowed:
          typeof data.rate_limit?.allowed === 'boolean' ? data.rate_limit.allowed : null,
        credits: data.credits
          ? {
              hasCredits: data.credits.has_credits === true,
              unlimited: data.credits.unlimited === true,
              balance:
                typeof data.credits.balance === 'string' &&
                /^[0-9]+(?:\.[0-9]+)?$/.test(data.credits.balance)
                  ? data.credits.balance
                  : null,
            }
          : null,
        aiCredits: null,
        resetCredits: asNumber(data.rate_limit_reset_credits?.available_count),
        quotaGroups: [{ key: 'openai', name: 'OpenAI Codex', description: '', windows }],
        windows,
      };
    },
    async resetQuota(client, accountId, timeoutMs) {
      return client.request(
        `/admin/openai/accounts/${accountId}/reset-quota`,
        '暂时无法确认重置结果',
        { method: 'POST', timeoutMs }
      );
    },
    selectWakeupModel: selectLightestCodexModel,
    doubleFullPairs(windows) {
      const w5h = windows.find((w) => w.id === '5h');
      const w7d = windows.find((w) => w.id === '7d');
      return w5h && w7d ? [{ poolKey: 'openai', fiveHour: w5h, weekly: w7d }] : [];
    },
  };
}
