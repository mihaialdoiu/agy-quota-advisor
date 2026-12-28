// Quota headroom analysis, cost breakdown, and deterministic model selection advisor.
import { FALLBACK_PRICE_RULES, MODEL_CAPABILITY_TIERS } from '../pricing/fallback-snapshot.mjs';
import {
  aggregateModelsCost,
  calculateTokenCost,
  formatUsd,
  normalizeModelKey,
  resolveModelPricing,
} from '../pricing/calculator.mjs';

export const VALID_TASK_TYPES = ['routine', 'coding', 'complex'];

export const ANTIGRAVITY_AVAILABLE_MODELS = new Set([
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-helium',
]);

export const QUOTA_THRESHOLDS = {
  conserve: 0.25,
  low: 0.10,
};

function formatCountdown(resetAt, nowMs) {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return 'Resetting soon';
  const totalMin = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${Math.max(1, mins)}m`;
}

export function classifyQuotaStatus(remainingFraction) {
  if (typeof remainingFraction !== 'number' || !Number.isFinite(remainingFraction)) return 'unknown';
  if (remainingFraction <= 0) return 'exhausted';
  if (remainingFraction < QUOTA_THRESHOLDS.low) return 'low';
  if (remainingFraction < QUOTA_THRESHOLDS.conserve) return 'conserve';
  return 'healthy';
}

function effectiveRemainingFraction(group) {
  if (!group || typeof group !== 'object') return null;
  let min = typeof group.remainingFraction === 'number' && Number.isFinite(group.remainingFraction)
    ? group.remainingFraction
    : null;
  if (group.windows && typeof group.windows === 'object') {
    for (const w of Object.values(group.windows)) {
      if (w && typeof w.remainingFraction === 'number' && Number.isFinite(w.remainingFraction)) {
        min = min === null ? w.remainingFraction : Math.min(min, w.remainingFraction);
      }
    }
  }
  return min;
}

function matchQuotaGroupForModel(modelKey, quotaGroups, pricingOpts = {}) {
  if (!Array.isArray(quotaGroups) || !quotaGroups.length) return null;
  const norm = normalizeModelKey(modelKey);
  // 1. Explicit model list match (resolves MODEL_PLACEHOLDER_M* aliases too)
  for (const group of quotaGroups) {
    if (!Array.isArray(group.models)) continue;
    for (const m of group.models) {
      const mNorm = normalizeModelKey(m);
      if (mNorm && (mNorm === norm || mNorm.includes(norm) || norm.includes(mNorm))) {
        return group;
      }
      const mResolved = resolveModelPricing(m, pricingOpts)?.key;
      if (mResolved && mResolved === norm) {
        return group;
      }
    }
  }
  // 2. Family match on group label/id
  for (const group of quotaGroups) {
    const label = `${group.id || ''} ${group.label || ''}`.toLowerCase();
    if (norm.startsWith('gemini-') && /gemini/.test(label)) {
      if (/argon/.test(norm) && /argon/.test(label)) return group;
      if (/neon/.test(norm) && /neon/.test(label)) return group;
      if (!/argon|neon/.test(label)) return group;
    }
  }
  return null;
}

function estimateBlendedRate(pricing) {
  if (!pricing) return Infinity;
  // Weighted cost per 1M typical coding turn tokens (60% cache read, 25% uncached input, 15% output)
  return (0.25 * pricing.input) + (0.60 * (pricing.cacheRead ?? 0)) + (0.15 * pricing.output);
}

function scoreModelForTask(row, taskType) {
  if (row.status === 'exhausted') return -1000;
  const quality = row.qualityRank || 3;
  const blended = Number.isFinite(row.blendedPer1M) ? row.blendedPer1M : 10;
  const costPenalty = Math.log10(Math.max(0.1, blended) + 1) * 10;

  let score = 0;
  if (taskType === 'routine') {
    score = 60 - costPenalty * 2.4 + (row.tier === 'fast' ? 18 : row.tier === 'balanced' ? 4 : -12) + quality * 1.2;
  } else if (taskType === 'complex') {
    score = quality * 10 + (row.tier === 'flagship' ? 22 : row.tier === 'balanced' ? 8 : -10) - costPenalty * 0.4;
  } else {
    // coding (default): balance capability, speed, and cost efficiency
    score = quality * 6 + (row.tier === 'balanced' ? 16 : row.tier === 'flagship' ? 10 : 6) - costPenalty * 1.1;
  }

  if (row.status === 'low') score -= 35;
  else if (row.status === 'conserve') score -= 12;
  else if (row.status === 'healthy') score += 8;

  return score;
}

function priceRecordsList(records, baseOpts) {
  let totalUsd = 0;
  let pricedCount = 0;
  const pricedModels = new Set();
  const unpricedModels = new Set();
  const byModel = {};

  for (const rec of records) {
    const day = typeof rec.timestamp === 'string' && rec.timestamp.length >= 10
      ? rec.timestamp.slice(0, 10)
      : baseOpts.date;
    const cost = calculateTokenCost(rec.model, { ...rec, requests: 1 }, { ...baseOpts, date: day });
    if (cost) {
      totalUsd += cost.totalUsd;
      pricedCount++;
      pricedModels.add(rec.model);
      if (!byModel[rec.model]) {
        byModel[rec.model] = {
          totalUsd: 0,
          inputUsd: 0,
          cacheReadUsd: 0,
          cacheWriteUsd: 0,
          outputUsd: 0,
          rateKey: cost.rateKey,
          rateSource: cost.rateSource,
          estimated: true,
        };
      }
      byModel[rec.model].totalUsd += cost.totalUsd;
      byModel[rec.model].inputUsd += cost.inputUsd;
      byModel[rec.model].cacheReadUsd += cost.cacheReadUsd;
      byModel[rec.model].cacheWriteUsd += cost.cacheWriteUsd;
      byModel[rec.model].outputUsd += cost.outputUsd;
    } else {
      unpricedModels.add(rec.model);
    }
  }

  return {
    totalUsd: pricedCount > 0 ? totalUsd : null,
    pricedModels: pricedModels.size,
    unpricedModels: unpricedModels.size,
    complete: pricedModels.size > 0 && unpricedModels.size === 0,
    byModel,
    estimated: true,
  };
}

function buildWindowCost(windowSummary, pricingOpts) {
  const agg = Array.isArray(windowSummary?.records)
    ? priceRecordsList(windowSummary.records, pricingOpts)
    : aggregateModelsCost(windowSummary?.byModel || {}, pricingOpts);
  return {
    requests: windowSummary?.totals?.requests || 0,
    uncachedInput: windowSummary?.totals?.uncachedInput || 0,
    cacheRead: windowSummary?.totals?.cacheRead || 0,
    cacheWrite: windowSummary?.totals?.cacheWrite || 0,
    output: windowSummary?.totals?.output || 0,
    thinking: windowSummary?.totals?.thinking || 0,
    cacheHitRate: windowSummary?.totals?.cacheHitRate ?? null,
    estimatedUsd: agg.totalUsd,
    estimatedUsdFormatted: formatUsd(agg.totalUsd),
    pricedModels: agg.pricedModels,
    unpricedModels: agg.unpricedModels,
    complete: agg.complete,
    byModelCost: agg.byModel,
  };
}

/**
 * Build a complete advisor report combining live/fallback pricing, quota headroom,
 * usage cost summaries, and deterministic model recommendations.
 */
export function buildAdvisorReport({
  userStatus = null,
  usageSummary = null,
  liveRules = [],
  overrides = [],
  pricingStatus = null,
  taskType = 'coding',
  now = Date.now(),
} = {}) {
  const normalizedTask = VALID_TASK_TYPES.includes(taskType) ? taskType : 'coding';
  const day = new Date(now).toISOString().slice(0, 10);
  const pricingOpts = { overrides, liveRules, date: day };

  const quotaGroupsRaw = Array.isArray(userStatus?.quotaGroups) ? userStatus.quotaGroups : [];
  const quotaGroups = quotaGroupsRaw.map(g => {
    const windows = {};
    if (g.windows && typeof g.windows === 'object') {
      for (const [wKey, w] of Object.entries(g.windows)) {
        if (!w || typeof w !== 'object') continue;
        windows[wKey] = {
          ...w,
          remainingPercent: typeof w.remainingFraction === 'number' ? Math.round(w.remainingFraction * 100) : null,
          status: classifyQuotaStatus(w.remainingFraction),
          resetIn: formatCountdown(w.resetAt, now),
        };
      }
    }
    return {
      ...g,
      remainingPercent: typeof g.remainingFraction === 'number' ? Math.round(g.remainingFraction * 100) : null,
      status: classifyQuotaStatus(g.remainingFraction),
      resetIn: formatCountdown(g.resetAt, now),
      windows,
    };
  });

  const byConversation = (Array.isArray(usageSummary?.byConversation) ? usageSummary.byConversation : [])
    .map(c => {
      const agg = Array.isArray(c.records)
        ? priceRecordsList(c.records, pricingOpts)
        : aggregateModelsCost(c.byModel || {}, pricingOpts);
      const t = c.totals || {};
      const modelEntries = Object.entries(c.byModel || {})
        .map(([model, b]) => ({
          model,
          tokens: (b.uncachedInput || 0) + (b.cacheRead || 0) + (b.output || 0),
        }))
        .sort((a, b) => b.tokens - a.tokens);
      return {
        conversationId: c.conversationId,
        shortId: c.shortId || String(c.conversationId || '').slice(0, 8),
        title: c.title || `Session ${String(c.conversationId || '').slice(0, 8)}`,
        project: c.project || 'Unassigned',
        updatedAt: c.updatedAt || null,
        requests: t.requests || 0,
        uncachedInput: t.uncachedInput || 0,
        cacheRead: t.cacheRead || 0,
        totalInput: (t.uncachedInput || 0) + (t.cacheRead || 0),
        output: t.output || 0,
        thinking: t.thinking || 0,
        cacheHitRate: t.cacheHitRate ?? null,
        primaryModel: modelEntries[0]?.model || null,
        estimatedUsd: agg.totalUsd,
        estimatedUsdFormatted: formatUsd(agg.totalUsd),
      };
    })
    .sort((a, b) => (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) || b.requests - a.requests);

  const byProject = (Array.isArray(usageSummary?.byProject) ? usageSummary.byProject : [])
    .map(p => {
      const agg = Array.isArray(p.records)
        ? priceRecordsList(p.records, pricingOpts)
        : aggregateModelsCost(p.byModel || {}, pricingOpts);
      const t = p.totals || {};
      return {
        project: p.project || 'Unassigned',
        conversationCount: p.conversationCount || 0,
        requests: t.requests || 0,
        uncachedInput: t.uncachedInput || 0,
        cacheRead: t.cacheRead || 0,
        totalInput: (t.uncachedInput || 0) + (t.cacheRead || 0),
        output: t.output || 0,
        thinking: t.thinking || 0,
        cacheHitRate: t.cacheHitRate ?? null,
        estimatedUsd: agg.totalUsd,
        estimatedUsdFormatted: formatUsd(agg.totalUsd),
      };
    })
    .sort((a, b) => (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) || b.requests - a.requests);

  const allByModel = usageSummary?.allTime?.byModel || usageSummary?.last7Days?.byModel || {};
  const allCostByModel = Array.isArray(usageSummary?.allTime?.records)
    ? priceRecordsList(usageSummary.allTime.records, pricingOpts).byModel
    : null;
  const byModel = Object.entries(allByModel)
    .map(([model, b]) => {
      const cost = allCostByModel?.[model] || calculateTokenCost(model, b, pricingOpts);
      const denom = (b.uncachedInput || 0) + (b.cacheRead || 0);
      return {
        model,
        rateKey: cost?.rateKey || null,
        rateSource: cost?.rateSource || null,
        requests: b.requests || 0,
        uncachedInput: b.uncachedInput || 0,
        cacheRead: b.cacheRead || 0,
        totalInput: denom,
        output: b.output || 0,
        thinking: b.thinking || 0,
        cacheHitRate: denom > 0 ? (b.cacheRead || 0) / denom : null,
        estimatedUsd: cost?.totalUsd ?? null,
        estimatedUsdFormatted: formatUsd(cost?.totalUsd ?? null),
      };
    })
    .sort((a, b) => (b.estimatedUsd ?? -1) - (a.estimatedUsd ?? -1) || b.requests - a.requests);

  const usage = {
    activeConversationId: usageSummary?.activeConversationId || null,
    activeConversation: usageSummary?.activeConversation || null,
    recordCount: usageSummary?.recordCount || 0,
    session: buildWindowCost(usageSummary?.session, pricingOpts),
    today: buildWindowCost(usageSummary?.today, pricingOpts),
    last7Days: buildWindowCost(usageSummary?.last7Days, pricingOpts),
    byConversation,
    byProject,
    byModel,
  };

  // Average tokens per request over the last 7 days (for burn-rate context)
  const weekReqs = usage.last7Days.requests;
  const avgTurnTokens = weekReqs > 0
    ? Math.round((usage.last7Days.uncachedInput + usage.last7Days.cacheRead + usage.last7Days.output) / weekReqs)
    : null;
  const avgTurnCostUsd = weekReqs > 0 && typeof usage.last7Days.estimatedUsd === 'number'
    ? usage.last7Days.estimatedUsd / weekReqs
    : null;

  // Populate the comparison & recommendation table only with active Antigravity Gemini models
  const dynamicAvailable = new Set();
  for (const m of Array.isArray(userStatus?.availableModels) ? userStatus.availableModels : []) {
    const key = resolveModelPricing(m, pricingOpts)?.key || normalizeModelKey(m);
    if (key && key.startsWith('gemini-')) dynamicAvailable.add(key);
  }
  const activePoolSet = dynamicAvailable.size > 0 ? dynamicAvailable : ANTIGRAVITY_AVAILABLE_MODELS;

  const candidateKeys = new Set(activePoolSet);

  const labelByKey = new Map(FALLBACK_PRICE_RULES.map(r => [r.key, r.label]));

  const models = [];
  for (const key of candidateKeys) {
    const pricing = resolveModelPricing(key, pricingOpts);
    if (!pricing) continue;
    const meta = MODEL_CAPABILITY_TIERS[key] || { tier: 'balanced', contextWindow: null, qualityRank: 5 };
    const matchedGroup = matchQuotaGroupForModel(key, quotaGroups, pricingOpts);
    const remainingFraction = effectiveRemainingFraction(matchedGroup);
    const status = classifyQuotaStatus(remainingFraction);
    const blendedPer1M = estimateBlendedRate(pricing);

    const row = {
      key,
      label: labelByKey.get(key) || key,
      tier: meta.tier,
      qualityRank: meta.qualityRank,
      contextWindow: meta.contextWindow,
      inputPer1M: pricing.input,
      cacheReadPer1M: pricing.cacheRead,
      outputPer1M: pricing.output,
      blendedPer1M: Number(blendedPer1M.toFixed(4)),
      rateSource: pricing.source,
      quotaGroup: matchedGroup?.label || null,
      remainingFraction,
      remainingPercent: typeof remainingFraction === 'number' ? Math.round(remainingFraction * 100) : null,
      resetIn: matchedGroup?.resetIn || null,
      status,
    };
    row.score = Number(scoreModelForTask(row, normalizedTask).toFixed(2));
    models.push(row);
  }

  models.sort((a, b) => b.score - a.score || a.blendedPer1M - b.blendedPer1M);

  const recommendable = models.filter(m => activePoolSet.has(m.key));
  const pool = recommendable.length ? recommendable : models;
  const recommended = pool.find(m => m.status !== 'exhausted') || pool[0] || null;
  const budgetPick = [...pool]
    .filter(m => m.status !== 'exhausted' && m.key !== recommended?.key && m.blendedPer1M < (recommended?.blendedPer1M ?? Infinity))
    .sort((a, b) => a.blendedPer1M - b.blendedPer1M)[0] || null;

  let rationale = 'No priced models available.';
  if (recommended) {
    const parts = [
      `Best for ${normalizedTask} tasks based on capability tier (${recommended.tier}) and blended rate ($${recommended.blendedPer1M.toFixed(2)}/1M).`,
    ];
    if (recommended.remainingPercent !== null) {
      parts.push(`Quota headroom: ${recommended.remainingPercent}%${recommended.resetIn ? ` (resets in ${recommended.resetIn})` : ''}.`);
    } else {
      parts.push('Live quota unavailable — ranking uses pricing & capability tier.');
    }
    if (recommended.status === 'low') {
      parts.push('Warning: remaining quota is below 10%. Consider switching to a lower-cost model until reset.');
    } else if (recommended.status === 'conserve') {
      parts.push('Heads-up: remaining quota is below 25%. Reserve for high-value turns.');
    }
    if (recommended.rateSource === 'live') {
      parts.push('Using live Google AI pricing.');
    }
    rationale = parts.join(' ');
  }

  const lowQuotaWarnings = [];
  for (const g of quotaGroups) {
    if (g.status === 'low' || g.status === 'exhausted' || g.status === 'conserve') {
      lowQuotaWarnings.push({
        group: g.label,
        window: '5h',
        status: g.status,
        remainingPercent: g.remainingPercent,
        resetIn: g.resetIn,
        resetAt: g.resetAt || null,
      });
    }
    const weekly = g.windows?.weekly;
    if (weekly && (weekly.status === 'low' || weekly.status === 'exhausted' || weekly.status === 'conserve')) {
      lowQuotaWarnings.push({
        group: `${g.label} (Weekly)`,
        window: 'weekly',
        status: weekly.status,
        remainingPercent: weekly.remainingPercent,
        resetIn: weekly.resetIn,
        resetAt: weekly.resetAt || null,
      });
    }
  }

  return {
    generatedAt: new Date(now).toISOString(),
    taskType: normalizedTask,
    lsAvailable: Boolean(userStatus?.available),
    plan: {
      planName: userStatus?.planName || null,
      tierName: userStatus?.tierName || null,
      availablePromptCredits: userStatus?.availablePromptCredits ?? null,
      availableFlowCredits: userStatus?.availableFlowCredits ?? null,
      monthlyPromptCredits: userStatus?.monthlyPromptCredits ?? null,
      monthlyFlowCredits: userStatus?.monthlyFlowCredits ?? null,
    },
    pricing: pricingStatus || {
      mode: liveRules?.length ? 'live' : 'fallback',
      liveModelCount: liveRules?.length || 0,
      fetchedAt: null,
      sourceUrl: null,
    },
    burnRate: {
      avgTurnTokens,
      avgTurnCostUsd,
      avgTurnCostFormatted: formatUsd(avgTurnCostUsd),
    },
    quotaGroups,
    lowQuotaWarnings,
    usage,
    recommendation: {
      primary: recommended,
      budgetAlternative: budgetPick,
      rationale,
    },
    availableModels: [...activePoolSet],
    availableModelsSource: dynamicAvailable.size > 0 ? 'live' : 'fallback',
    models: models.slice(0, 14),
  };
}
