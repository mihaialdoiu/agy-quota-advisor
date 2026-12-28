// Deterministic pricing resolution and token-to-USD cost calculator.
// Precedence: user overrides > live synced Google AI catalog > bundled fallback.
import { FALLBACK_PRICE_RULES } from './fallback-snapshot.mjs';

export const MAX_INPUT_RATE_USD = 200;
export const MAX_OUTPUT_RATE_USD = 500;
export const EXCLUDED_MEDIA_MODEL_RE = /\b(?:tts|image|live|transcribe|omni|embedding|lyria|genie|decision|robotics|nano-banana|gemma)\b/;

const SUFFIX_RE = /-(?:n|xhigh|extra-high|extrahigh|extra|high|medium|low|max|thinking|trial|tiered|preview|latest|orchestrator)$/;
const UNSAFE_CTRL_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

function cleanText(value, max = 128) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_CTRL_RE, '').trim().slice(0, max);
}

function nonNegFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function countOrNull(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function normalizeDay(date) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date.trim())) return date.trim().slice(0, 10);
  if (date instanceof Date && Number.isFinite(date.getTime())) return date.toISOString().slice(0, 10);
  if (typeof date === 'number' && Number.isFinite(date)) return new Date(date).toISOString().slice(0, 10);
  return new Date().toISOString().slice(0, 10);
}

/**
 * Normalize a model name or slug into a canonical lookup key without
 * effort/tier/preview suffixes or provider prefixes.
 */
export function normalizeModelKey(raw) {
  let s = cleanText(raw, 128).toLowerCase();
  if (!s) return '';
  s = s
    .replace(/^(?:models|word|google|anthropic|openai)\//, '')
    .replace(/@(?:default|\d{8})(?=$|[-_\s()])/g, '')
    .replace(/\(([^)]*)\)/g, ' $1 ')
    .replace(/(\d)[._-](\d)/g, '$1.$2')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
  for (let i = 0; i < 4; i++) {
    const next = s.replace(SUFFIX_RE, '');
    if (next === s) break;
    s = next;
  }
  return s;
}

const validRate = (value, max) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max;
const validCacheRate = (value, maxInput) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maxInput;

function sanitizeTier(tier) {
  if (!tier || typeof tier !== 'object' || Array.isArray(tier)) return null;
  if (!validRate(tier.input, MAX_INPUT_RATE_USD) || !validRate(tier.output, MAX_OUTPUT_RATE_USD)) return null;
  const cacheRead = tier.cacheRead === undefined || tier.cacheRead === null ? 0 : tier.cacheRead;
  if (!validCacheRate(cacheRead, tier.input)) return null;
  const cacheWrite = tier.cacheWrite === undefined || tier.cacheWrite === null ? 0 : tier.cacheWrite;
  if (typeof cacheWrite !== 'number' || !Number.isFinite(cacheWrite) || cacheWrite < 0 || cacheWrite > MAX_INPUT_RATE_USD) {
    return null;
  }
  return {
    input: tier.input,
    cacheRead,
    cacheWrite,
    output: tier.output,
  };
}

/**
 * Validate and sanitize a pricing rule from live docs, cache, or user overrides.
 * Rejects malformed, non-chat media, or out-of-bounds rate records.
 */
export function sanitizePricingRule(entry, { allowAnyProvider = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const key = normalizeModelKey(entry.key || '');
  if (!key || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(key)) return null;
  if (!allowAnyProvider && !key.startsWith('gemini-')) return null;
  if (EXCLUDED_MEDIA_MODEL_RE.test(key)) return null;

  const base = sanitizeTier(entry);
  if (!base) return null;

  const rawMatchKeys = Array.isArray(entry.matchKeys) ? entry.matchKeys : [key];
  const matchKeys = [];
  const seen = new Set();
  const addKey = candidate => {
    const norm = normalizeModelKey(candidate);
    if (!norm || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(norm)) return;
    if (!allowAnyProvider && !norm.startsWith('gemini-')) return;
    if (EXCLUDED_MEDIA_MODEL_RE.test(norm) || seen.has(norm)) return;
    if (matchKeys.length >= 16) return;
    seen.add(norm);
    matchKeys.push(norm);
  };
  addKey(key);
  for (const item of rawMatchKeys) addKey(item);
  if (!matchKeys.length) return null;

  const out = { key, matchKeys, ...base };
  if (entry.longAt !== undefined && entry.long !== undefined) {
    const longAt = countOrNull(entry.longAt);
    const longTier = sanitizeTier(entry.long);
    if (longAt !== null && longAt >= 10_000 && longAt <= 10_000_000 && longTier) {
      out.longAt = longAt;
      out.long = longTier;
    }
  }
  if (typeof entry.scheduledFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(entry.scheduledFrom) && entry.scheduled !== undefined) {
    const scheduledTier = sanitizeTier(entry.scheduled);
    if (scheduledTier) {
      out.scheduledFrom = entry.scheduledFrom;
      out.scheduled = scheduledTier;
    }
  }
  return out;
}

function applyScheduledCutover(rule, day) {
  if (rule.scheduledFrom && rule.scheduled && day >= rule.scheduledFrom) {
    return {
      ...rule,
      input: rule.scheduled.input,
      cacheRead: rule.scheduled.cacheRead,
      cacheWrite: rule.scheduled.cacheWrite,
      output: rule.scheduled.output,
      cutoverApplied: rule.scheduledFrom,
    };
  }
  return rule;
}

function indexRules(rules, allowAnyProvider) {
  const index = new Map();
  if (!Array.isArray(rules)) return index;
  for (const raw of rules) {
    const rule = sanitizePricingRule(raw, { allowAnyProvider });
    if (!rule) continue;
    for (const mk of rule.matchKeys) {
      if (!index.has(mk)) index.set(mk, rule);
    }
  }
  return index;
}

function findFallbackRule(rawLower, normalizedKey) {
  for (const rule of FALLBACK_PRICE_RULES) {
    if (rule.test(rawLower) || (normalizedKey && rule.test(normalizedKey))) {
      return rule;
    }
  }
  return null;
}

function formatRuleOutput(rule, source, day) {
  const effective = applyScheduledCutover(rule, day);
  return {
    key: effective.key,
    source,
    input: effective.input,
    cacheRead: effective.cacheRead ?? 0,
    cacheWrite: effective.cacheWrite ?? 0,
    output: effective.output,
    ...(effective.longAt && effective.long ? { longAt: effective.longAt, long: { ...effective.long } } : {}),
    ...(effective.cutoverApplied ? { cutoverApplied: effective.cutoverApplied } : {}),
  };
}

/**
 * Resolve pricing rates with strict precedence:
 *   1. User overrides (`override`)
 *   2. Live synced Google AI pricing catalog (`live`)
 *   3. Bundled fallback snapshot (`fallback`)
 */
export function resolveModelPricing(modelName, { overrides = null, liveRules = null, date = null } = {}) {
  const raw = cleanText(modelName, 128).toLowerCase();
  if (!raw || /^(?:byom|unknown)$/.test(raw) || EXCLUDED_MEDIA_MODEL_RE.test(raw)) return null;
  const normalized = normalizeModelKey(raw);
  const day = normalizeDay(date);

  const fallbackMatch = findFallbackRule(raw, normalized);
  const lookupKeys = [];
  if (normalized) lookupKeys.push(normalized);
  if (fallbackMatch?.key && !lookupKeys.includes(fallbackMatch.key)) lookupKeys.push(fallbackMatch.key);

  // 1. User overrides
  if (overrides) {
    const overrideIndex = overrides instanceof Map ? overrides : indexRules(overrides, true);
    for (const key of lookupKeys) {
      const hit = overrideIndex.get(key);
      if (hit) return formatRuleOutput(hit, 'override', day);
    }
  }

  // 2. Live synced catalog (takes precedence over bundled fallback rates!)
  if (liveRules) {
    const liveIndex = liveRules instanceof Map ? liveRules : indexRules(liveRules, false);
    for (const key of lookupKeys) {
      const hit = liveIndex.get(key);
      if (hit) return formatRuleOutput(hit, 'live', day);
    }
  }

  // 3. Bundled fallback snapshot
  if (fallbackMatch) {
    return formatRuleOutput(fallbackMatch, 'fallback', day);
  }

  return null;
}

/**
 * Compute deterministic USD cost breakdown for a model's token bucket.
 */
export function calculateTokenCost(modelName, usage = {}, opts = {}) {
  const pricing = resolveModelPricing(modelName, opts);
  if (!pricing || !usage || typeof usage !== 'object') return null;

  const uncachedInput = nonNegFinite(usage.uncachedInput ?? usage.uncached ?? usage.inputTokens ?? usage.input ?? 0);
  const cacheRead = nonNegFinite(usage.cacheRead ?? usage.cacheReadTokens ?? 0);
  const cacheWrite = nonNegFinite(usage.cacheWrite ?? usage.cacheWriteTokens ?? 0);
  const output = nonNegFinite(usage.output ?? usage.outputTokens ?? 0);
  if (uncachedInput === null || cacheRead === null || cacheWrite === null || output === null) return null;

  const requests = countOrNull(usage.requests);
  const totalInput = uncachedInput + cacheRead + cacheWrite;
  const avgPromptTokens = requests !== null && requests > 0 ? totalInput / requests : totalInput;
  const isLong = Boolean(pricing.longAt && pricing.long && avgPromptTokens > pricing.longAt);

  const rates = isLong
    ? {
        input: pricing.long.input,
        cacheRead: pricing.long.cacheRead ?? 0,
        cacheWrite: pricing.long.cacheWrite ?? 0,
        output: pricing.long.output,
      }
    : {
        input: pricing.input,
        cacheRead: pricing.cacheRead ?? 0,
        cacheWrite: pricing.cacheWrite ?? 0,
        output: pricing.output,
      };

  const inputUsd = (uncachedInput / 1e6) * rates.input;
  const cacheReadUsd = (cacheRead / 1e6) * rates.cacheRead;
  const cacheWriteUsd = (cacheWrite / 1e6) * rates.cacheWrite;
  const outputUsd = (output / 1e6) * rates.output;
  const totalUsd = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;

  return {
    totalUsd,
    inputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    outputUsd,
    tierUsed: isLong ? 'long' : 'standard',
    rateKey: pricing.key,
    rateSource: pricing.source,
    rates,
    estimated: true,
  };
}

/**
 * Aggregate USD cost across a map or array of model token buckets.
 */
export function aggregateModelsCost(modelBuckets, opts = {}) {
  const entries = Array.isArray(modelBuckets)
    ? modelBuckets.map(item => [item?.model || '', item])
    : modelBuckets && typeof modelBuckets === 'object'
      ? Object.entries(modelBuckets)
      : [];

  let totalUsd = 0;
  let pricedModels = 0;
  let unpricedModels = 0;
  const byModel = {};

  for (const [model, bucket] of entries) {
    if (!bucket || typeof bucket !== 'object') continue;
    const hasTokens = (bucket.uncachedInput ?? bucket.uncached ?? bucket.inputTokens ?? bucket.input ?? 0) > 0 ||
      (bucket.cacheRead ?? bucket.cacheReadTokens ?? 0) > 0 ||
      (bucket.cacheWrite ?? bucket.cacheWriteTokens ?? 0) > 0 ||
      (bucket.output ?? bucket.outputTokens ?? 0) > 0;
    if (!hasTokens) continue;
    const cost = calculateTokenCost(model, bucket, opts);
    if (cost) {
      totalUsd += cost.totalUsd;
      pricedModels++;
      byModel[model] = cost;
    } else {
      unpricedModels++;
    }
  }

  return {
    totalUsd: pricedModels > 0 ? totalUsd : null,
    pricedModels,
    unpricedModels,
    complete: pricedModels > 0 && unpricedModels === 0,
    byModel,
    estimated: true,
  };
}

export function formatUsd(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '—';
  if (amount > 0 && amount < 0.01) return '<$0.01';
  if (amount >= 100) return `$${amount.toFixed(0)}`;
  return `$${amount.toFixed(2)}`;
}
