import { bucketLabel, bucketOrder, escapeHtml, formatResetTime } from './api.js';

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABELS = { low: 'Low', medium: 'Med', high: 'High', xhigh: 'Extra', max: 'Max' };

export const MODEL_CATALOG = [
  {
    id: 'orchestrator',
    name: 'Orchestrator',
    pool: 'gemini',
    matchExact: 'gemini-pro-orchestrator',
    matchPrefix: 'gemini-pro-orchestrator-',
    info: '规划 + 执行双模型协作：由高阶规划模型（Neon/Carbon/Argon）做只读分析与方案设计，再交由高速模型（Hydrogen）执行改代码与测试，兼顾质量、速度与配额效率。',
    unavailableReason:
      '当前套餐不支持：需付费 Google AI Pro（非普通试用）、Google AI Ultra 或 Gemini Enterprise 套餐。',
    shortUnavailable: '需付费 Pro / Ultra / 企业版',
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    pool: 'gemini',
    matchPrefix: 'gemini-4-neon-',
    info: '快速前沿编码与 Agent 主力模型，512K 上下文，综合能力与性价比最高，适合日常开发。',
    unavailableReason:
      '当前套餐不支持：需付费 Google AI Pro（或符合条件的设备试用）、Google AI Ultra 或 Gemini Enterprise；Free 与 Plus 套餐不可用。',
    shortUnavailable: '需付费 Pro / Ultra / 企业版',
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon',
    pool: 'gemini',
    matchPrefix: 'gemini-4-carbon-',
    info: 'Google 深度长程推理旗舰模型，适合复杂系统架构、大型重构与深度安全审计。',
    unavailableReason:
      '当前套餐不支持：需付费 Google AI Pro（或符合条件的设备试用）、Google AI Ultra 或 Gemini Enterprise；Free 与 Plus 套餐不可用。',
    shortUnavailable: '需付费 Pro / Ultra / 企业版',
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    pool: 'gemini',
    matchPrefix: 'gemini-4-hydrogen-',
    info: '高速高性价比日常执行模型，响应极快，全套餐（含 Free / Plus / Pro / Ultra / Enterprise）均可用。',
    unavailableReason: '当前账号未下发该模型，请检查账号地区支持状态或重新登录。',
    shortUnavailable: '当前账号未下发',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    pool: '3p',
    matchPrefix: 'claude-opus-5-5-',
    info: 'Anthropic 旗舰推理与终端编码模型，走独立的 Claude & GPT 配额池。',
    unavailableReason:
      '当前套餐不支持：仅限非试用付费 Google AI Pro、Google AI Ultra，或已在 Model Garden 启用的 Gemini Enterprise 账号（Free / Plus / Pro 试用不可用）。',
    shortUnavailable: '仅限付费 Pro / Ultra',
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    pool: '3p',
    matchPrefix: 'claude-sonnet-5-5-',
    info: 'Anthropic 高速日常编码模型，走独立的 Claude & GPT 配额池。',
    unavailableReason:
      '当前套餐不支持：仅限非试用付费 Google AI Pro、Google AI Ultra，或已在 Model Garden 启用的 Gemini Enterprise 账号（Free / Plus / Pro 试用不可用）。',
    shortUnavailable: '仅限付费 Pro / Ultra',
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Argon',
    pool: 'gemini',
    matchPrefix: 'gemini-4-argon-',
    deprecatedDate: '2026-11-30',
    info: '早期 Gemini 4 推理型号。',
    deprecationNotice: '官方已公告将于 2026-11-30 下线移除，建议迁移至 Gemini 4 Neon 或 Carbon。',
    unavailableReason: '当前套餐不支持（需付费 Pro/Ultra/Enterprise），且官方将于 2026-11-30 移除该模型。',
    shortUnavailable: '需付费套餐 · 11/30 下线',
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    pool: 'gemini',
    matchPrefix: 'gemini-3.8-flash-',
    deprecatedDate: '2026-11-30',
    info: '上代快速轻量模型。',
    deprecationNotice: '官方已公告将于 2026-11-30 下线移除，建议改用速度与能力全面升级的 Gemini 4 Hydrogen。',
    unavailableReason: '旧代模型将于 2026-11-30 下线移除，建议直接使用 Gemini 4 Hydrogen。',
    shortUnavailable: '旧代模型 · 11/30 下线',
  },
  {
    id: 'gpt-oss-120b',
    name: 'GPT-OSS 120B',
    pool: '3p',
    matchPrefix: 'gpt-oss-120b-',
    deprecatedDate: '2026-11-30',
    info: '开源权重 120B 模型，走独立的 Claude & GPT 配额池。',
    deprecationNotice: '官方已公告将于 2026-11-30 下线移除。',
    unavailableReason: '仅限个人消费级账号（Gemini Enterprise 不提供），且将于 2026-11-30 下线移除。',
    shortUnavailable: '企业版不提供 · 11/30 下线',
  },
  {
    id: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    pool: '3p',
    matchPrefix: 'claude-opus-4-6-',
    deprecatedDate: '2026-11-30',
    info: '上代 Claude 旗舰模型（仅 Free 与部分旧订阅过渡提供）。',
    deprecationNotice: '官方已公告将于 2026-11-30 下线移除，建议使用 Claude Opus 5.5。',
    unavailableReason: '仅限部分 Free/旧 Pro 账号过渡使用（Ultra 与 Enterprise 不提供），且将于 2026-11-30 移除。',
    shortUnavailable: '过渡旧版 · 11/30 下线',
  },
  {
    id: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    pool: '3p',
    matchPrefix: 'claude-sonnet-4-6-',
    deprecatedDate: '2026-11-30',
    info: '上代 Claude 均衡模型（仅 Free 与部分旧订阅过渡提供）。',
    deprecationNotice: '官方已公告将于 2026-11-30 下线移除，建议使用 Claude Sonnet 5.5。',
    unavailableReason: '仅限部分 Free/旧 Pro 账号过渡使用（Ultra 与 Enterprise 不提供），且将于 2026-11-30 移除。',
    shortUnavailable: '过渡旧版 · 11/30 下线',
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro',
    pool: 'gemini',
    matchPrefix: 'gemini-3.1-pro-',
    enterpriseOnly: true,
    info: '企业兼容版 Gemini 3.1 Pro。',
    unavailableReason: '仅限 Gemini Enterprise 企业版账号使用，个人 Google AI（Free / Plus / Pro / Ultra）套餐不包含。',
    shortUnavailable: '仅限企业版',
  },
  {
    id: 'gemini-3.7-flash',
    name: 'Gemini 3.7 Flash',
    pool: 'gemini',
    matchPrefix: 'gemini-3.7-flash-',
    enterpriseOnly: true,
    info: '企业兼容版 Gemini 3.7 Flash。',
    unavailableReason: '仅限 Gemini Enterprise 企业版账号使用，个人套餐不包含。',
    shortUnavailable: '仅限企业版',
  },
  {
    id: 'gemini-3.6-flash',
    name: 'Gemini 3.6 Flash',
    pool: 'gemini',
    matchPrefix: 'gemini-3.6-flash-',
    enterpriseOnly: true,
    info: '企业兼容版 Gemini 3.6 Flash。',
    unavailableReason: '仅限 Gemini Enterprise 企业版账号使用，个人套餐不包含。',
    shortUnavailable: '仅限企业版',
  },
];

export function inferPlanBadge(availableModels) {
  const list = Array.isArray(availableModels) ? availableModels : [];
  if (!list.length) {
    return { label: 'Antigravity', title: '等待加载可用模型列表', badgeClass: 'agy-badge-muted' };
  }
  const ids = list.map((m) => String(m?.id || ''));
  const has = (prefix) => ids.some((id) => id === prefix || id.startsWith(prefix));

  if (has('gemini-3.1-pro-') || has('gemini-3.7-flash-')) {
    return {
      label: 'Enterprise',
      title: '基于当前账号可用模型推断：Gemini Enterprise',
      badgeClass: 'agy-badge-pro',
    };
  }
  if (has('gemini-4-neon-') && has('claude-opus-5-5-')) {
    return {
      label: 'Pro / Ultra',
      title: '基于当前账号已解锁模型推断为付费个人套餐（agy CLI 暂未返回 Pro 与 Ultra 的精确区分字段）',
      badgeClass: 'agy-badge-pro',
    };
  }
  if (has('gemini-4-neon-')) {
    return {
      label: 'Pro (Trial)',
      title: '基于当前账号可用模型推断：Google AI Pro 试用 / 设备权益',
      badgeClass: 'agy-badge-warn',
    };
  }
  if (has('gemini-4-hydrogen-')) {
    return {
      label: 'Free / Plus',
      title: '基于当前账号可用模型推断：Free / Plus 或标准试用',
      badgeClass: 'agy-badge-muted',
    };
  }
  return { label: 'Active', title: '当前账号已登录', badgeClass: 'agy-badge-pro' };
}

export function getAgentStatusBadge(agentSummary) {
  if (!agentSummary) {
    return { text: '状态同步中', badgeClass: 'agy-badge-muted', dotClass: 'agy-dot-off', pulse: false };
  }
  if (agentSummary.state === 'running') {
    return {
      text: `运行中 (${agentSummary.runningCount || 1})`,
      badgeClass: 'agy-badge-pro',
      dotClass: 'agy-dot-ok',
      pulse: true,
    };
  }
  if (agentSummary.state === 'standby') {
    return {
      text: `ACP 待命 (${agentSummary.processCount || 1})`,
      badgeClass: 'agy-badge-info',
      dotClass: 'agy-dot-info',
      pulse: false,
    };
  }
  return { text: '空闲', badgeClass: 'agy-badge-muted', dotClass: 'agy-dot-off', pulse: false };
}

function matchCatalogEntry(modelId) {
  const id = String(modelId || '');
  return (
    MODEL_CATALOG.find(
      (entry) => (entry.matchExact && id === entry.matchExact) || (entry.matchPrefix && id.startsWith(entry.matchPrefix))
    ) || null
  );
}

function getPoolExhaustion(groups) {
  const map = {};
  for (const group of Array.isArray(groups) ? groups : []) {
    const poolKey =
      group?.poolKey || (/claude|gpt/i.test(String(group?.name || '')) ? '3p' : 'gemini');
    const buckets = [...(group?.buckets || [])].sort((a, b) => bucketOrder(a) - bucketOrder(b));
    const exhaustedBucket = buckets.find((b) => Number(b?.remaining_fraction ?? 1) <= 0.001);
    if (exhaustedBucket) {
      map[poolKey] = {
        windowName: bucketLabel(exhaustedBucket),
        resetText: formatResetTime(exhaustedBucket.reset_time, 0, {
          timerState: exhaustedBucket.timerState,
        }),
      };
    }
  }
  return map;
}

function extractEffortSuffix(modelId) {
  const m = String(modelId || '').match(/-(low|medium|high|xhigh|max)$/i);
  return m ? m[1].toLowerCase() : null;
}

function stripEffortSuffix(modelId) {
  return String(modelId || '').replace(/-(low|medium|high|xhigh|max)$/i, '');
}

function stripLabelEffort(label) {
  return String(label || '').replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim();
}

function buildSortedVariants(entryId, matchedModels) {
  if (entryId === 'orchestrator') {
    const order = ['Neon', 'Carbon', 'Argon'];
    const variants = matchedModels.map((m) => {
      const lm = String(m.label || '').match(/\(([^)]+)\)/);
      let name = lm ? lm[1].trim() : '';
      if (!name) {
        if (m.id === 'gemini-pro-orchestrator') name = 'Carbon';
        else if (m.id.endsWith('-neon')) name = 'Neon';
        else if (m.id.endsWith('-argon')) name = 'Argon';
        else name = m.label || m.id;
      }
      return { id: m.id, label: m.label, shortLabel: name };
    });
    return variants.sort((a, b) => {
      const ia = order.indexOf(a.shortLabel);
      const ib = order.indexOf(b.shortLabel);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
  }

  return matchedModels
    .map((m) => {
      const eff = extractEffortSuffix(m.id);
      return {
        id: m.id,
        label: m.label,
        effort: eff || '',
        shortLabel: eff ? EFFORT_LABELS[eff] || eff : m.label,
      };
    })
    .sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a.effort);
      const ib = EFFORT_ORDER.indexOf(b.effort);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
}

function formatVariants(entryId, variants) {
  if (!variants.length) return '';
  return entryId === 'orchestrator'
    ? `Planner: ${variants.map((v) => v.shortLabel).join(' · ')}`
    : variants.map((v) => v.shortLabel).join(' · ');
}

export function buildModelItems(availableModels, activeModel, groups) {
  const liveList = Array.isArray(availableModels) ? availableModels : [];
  const groupedByCatalogId = new Map();
  const unknownBuckets = new Map();

  for (const model of liveList) {
    if (!model?.id) continue;
    const entry = matchCatalogEntry(model.id);
    if (entry) {
      if (!groupedByCatalogId.has(entry.id)) groupedByCatalogId.set(entry.id, []);
      groupedByCatalogId.get(entry.id).push(model);
    } else {
      const baseId = stripEffortSuffix(model.id);
      if (!unknownBuckets.has(baseId)) unknownBuckets.set(baseId, []);
      unknownBuckets.get(baseId).push(model);
    }
  }

  const poolExhaustedMap = getPoolExhaustion(groups);
  const hasOpus55 = groupedByCatalogId.has('claude-opus-5-5');
  const hasSonnet55 = groupedByCatalogId.has('claude-sonnet-5-5');
  const activeLower = String(activeModel || '').trim().toLowerCase();
  const items = [];

  MODEL_CATALOG.forEach((entry, index) => {
    const matched = groupedByCatalogId.get(entry.id) || [];
    const available = matched.length > 0;
    const exhaustion = entry.pool ? poolExhaustedMap[entry.pool] : null;
    const quotaExhausted = Boolean(available && exhaustion);
    const variants = available ? buildSortedVariants(entry.id, matched) : [];
    const isDefault =
      available &&
      Boolean(activeLower) &&
      variants.some((v) => v.id.toLowerCase() === activeLower || v.label.toLowerCase() === activeLower);

    let unavailableReason = entry.unavailableReason;
    let shortUnavailable = entry.shortUnavailable || '当前套餐不支持';
    if (entry.id === 'claude-opus-4-6' && hasOpus55) {
      unavailableReason = '当前付费账号已升级至 Claude Opus 5.5，不再下发旧代 4.6（且官方将于 2026-11-30 移除）。';
      shortUnavailable = '已升级至 Opus 5.5';
    } else if (entry.id === 'claude-sonnet-4-6' && hasSonnet55) {
      unavailableReason = '当前付费账号已升级至 Claude Sonnet 5.5，不再下发旧代 4.6（且官方将于 2026-11-30 移除）。';
      shortUnavailable = '已升级至 Sonnet 5.5';
    }

    let badgeType = 'info';
    let detailSeverity = 'info';
    let detailMain = entry.info;
    let detailSub = '';

    if (!available) {
      badgeType = 'warn';
      detailSeverity = 'warn';
      detailMain = unavailableReason;
      detailSub = `说明：${entry.info}`;
    } else if (quotaExhausted) {
      badgeType = 'danger';
      detailSeverity = 'danger';
      detailMain = `当前账号的 ${exhaustion.windowName}已耗尽（${exhaustion.resetText}），配额恢复前暂不可调用。`;
      detailSub = entry.deprecationNotice ? `${entry.info} · ${entry.deprecationNotice}` : entry.info;
    } else if (entry.deprecatedDate) {
      badgeType = 'warn';
      detailSeverity = 'warn';
      detailMain = entry.deprecationNotice || `官方将于 ${entry.deprecatedDate} 下线移除该模型。`;
      detailSub = entry.info;
    }

    let sortRank = index;
    if (available && entry.deprecatedDate) sortRank = 2000 + index;
    else if (!available && !entry.enterpriseOnly) sortRank = 3000 + index;
    else if (!available) sortRank = 4000 + index;

    items.push({
      id: entry.id,
      name: entry.name,
      pool: entry.pool,
      poolLabel: entry.pool === '3p' ? 'Claude/GPT 池' : 'Gemini 池',
      available,
      isDefault,
      isNew: false,
      deprecatedDate: entry.deprecatedDate || null,
      enterpriseOnly: Boolean(entry.enterpriseOnly),
      quotaExhausted,
      variants,
      variantsText: available ? formatVariants(entry.id, variants) : shortUnavailable,
      badgeType,
      detailSeverity,
      detailMain,
      detailSub,
      sortRank,
    });
  });

  let unknownIdx = 0;
  for (const [baseId, matched] of unknownBuckets.entries()) {
    const baseName = stripLabelEffort(matched[0]?.label) || baseId;
    const pool = /claude|gpt/i.test(baseId) ? '3p' : 'gemini';
    const exhaustion = poolExhaustedMap[pool];
    const quotaExhausted = Boolean(exhaustion);
    const variants = buildSortedVariants(baseId, matched);
    const isDefault =
      Boolean(activeLower) &&
      variants.some((v) => v.id.toLowerCase() === activeLower || v.label.toLowerCase() === activeLower);

    items.push({
      id: `custom:${baseId}`,
      name: baseName,
      pool,
      poolLabel: pool === '3p' ? 'Claude/GPT 池' : 'Gemini 池',
      available: true,
      isDefault,
      isNew: true,
      deprecatedDate: null,
      enterpriseOnly: false,
      quotaExhausted,
      variants,
      variantsText: formatVariants(baseId, variants),
      badgeType: quotaExhausted ? 'danger' : 'info',
      detailSeverity: quotaExhausted ? 'danger' : 'info',
      detailMain: quotaExhausted
        ? `当前账号的 ${exhaustion.windowName}已耗尽（${exhaustion.resetText}）。`
        : '由当前账号最新下发的可用模型（动态识别）。',
      detailSub: `模型标识前缀：${baseId}`,
      sortRank: 1000 + unknownIdx++,
    });
  }

  return items.sort((a, b) => a.sortRank - b.sortRank);
}

export function buildGroupedModelOptions(availableModels, activeModel) {
  const list = Array.isArray(availableModels) ? availableModels : [];
  const groups = { orchestrator: [], gemini: [], thirdParty: [] };
  let hasActiveMatch = false;

  for (const m of list) {
    if (!m?.label) continue;
    if (m.label === activeModel || m.id === activeModel) {
      hasActiveMatch = true;
    }
    if (String(m.id || '').includes('orchestrator') || /orchestrator/i.test(m.label)) {
      groups.orchestrator.push(m);
    } else if (/claude|gpt/i.test(String(m.id || m.label))) {
      groups.thirdParty.push(m);
    } else {
      groups.gemini.push(m);
    }
  }

  const renderGroup = (label, arr) => {
    if (!arr.length) return '';
    const opts = arr
      .map((m) => {
        const selected = m.label === activeModel || m.id === activeModel ? 'selected' : '';
        return `<option value="${escapeHtml(m.label)}" ${selected}>${escapeHtml(m.label)}</option>`;
      })
      .join('');
    return `<optgroup label="${escapeHtml(label)}">${opts}</optgroup>`;
  };

  const fallbackOption =
    activeModel && list.length && !hasActiveMatch
      ? `<option value="" selected disabled>当前配置不可用：${escapeHtml(activeModel)}（请重选）</option>`
      : '';

  return (
    fallbackOption +
    renderGroup('Orchestrator 双模型协作', groups.orchestrator) +
    renderGroup('Gemini 模型池', groups.gemini) +
    renderGroup('Claude & GPT 模型池', groups.thirdParty)
  );
}
