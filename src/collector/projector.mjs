// Strictly allowlisted data-minimization projector for Antigravity trajectories.
// Strips all prompt text, response text, tool arguments/outputs, file contents,
// emails, and credentials. Only numeric token counts, model IDs, and timestamps
// survive projection.

const UNSAFE_CTRL_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const MAX_MODEL_LEN = 120;
const MAX_ID_LEN = 128;

function cleanShortString(value, max = MAX_MODEL_LEN) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(UNSAFE_CTRL_RE, '').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, max);
}

function tokenInt(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function isoTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value.trim())) {
    const ms = Date.parse(value.trim());
    if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
  }
  return null;
}

function pickFirstInt(obj, keys) {
  for (const key of keys) {
    const val = tokenInt(obj?.[key]);
    if (val !== null) return val;
  }
  return 0;
}

function pickOptionalInt(obj, keys) {
  for (const key of keys) {
    const val = tokenInt(obj?.[key]);
    if (val !== null) return val;
  }
  return null;
}

function sanitizeUsageObject(rawUsage, rawChat = null) {
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) return null;

  const rawPrompt = pickFirstInt(rawUsage, ['inputTokens', 'promptTokens', 'promptTokenCount']);
  const cacheRead = pickFirstInt(rawUsage, [
    'cacheReadTokens',
    'cacheReadInputTokens',
    'cachedTokens',
    'cachedContentTokenCount',
  ]);
  const cacheWrite = pickFirstInt(rawUsage, [
    'cacheWriteTokens',
    'cacheCreationInputTokens',
    'cacheCreationTokens',
  ]);

  // Some providers report promptTokens inclusive of cache reads; others report uncached separately.
  const explicitUncached = pickOptionalInt(rawUsage, ['uncachedInputTokens', 'uncachedTokens']);
  const uncachedInput = explicitUncached !== null
    ? explicitUncached
    : (rawUsage.inputTokensIncludesCache === true || rawUsage.cachedContentTokenCount !== undefined)
      ? Math.max(0, rawPrompt - cacheRead - cacheWrite)
      : rawPrompt;

  const output = pickFirstInt(rawUsage, ['outputTokens', 'candidatesTokenCount', 'completionTokens']);
  const thinking = pickFirstInt(rawUsage, ['thinkingTokens', 'thinkingOutputTokens', 'thoughtsTokenCount']);
  const total = pickOptionalInt(rawUsage, ['totalTokens', 'totalTokenCount'])
    ?? (uncachedInput + cacheRead + cacheWrite + output);

  if (uncachedInput === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0 && thinking === 0) {
    return null;
  }

  const model = cleanShortString(
    rawChat?.modelDisplayName
      || rawChat?.responseModel
      || rawUsage.model
      || rawChat?.model
      || '',
    MAX_MODEL_LEN,
  ) || 'unknown';

  const turnId = cleanShortString(rawUsage.responseId || rawUsage.messageId || '', MAX_ID_LEN);
  const timestamp = isoTimestamp(
    rawUsage.timestamp
      || rawUsage.createdAt
      || rawChat?.createdAt
      || rawChat?.timestamp,
  );

  return {
    model,
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    thinking,
    totalTokens: total,
    ...(turnId ? { turnId } : {}),
    ...(timestamp ? { timestamp } : {}),
  };
}

/**
 * Project a raw Antigravity trajectory payload down to strictly numeric usage
 * entries and metadata. Never retains prompt/response text, tool data, or PII.
 */
export function projectTrajectoryPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { conversationId: null, updatedAt: null, entries: [] };
  }
  const trajectory = raw.trajectory && typeof raw.trajectory === 'object' ? raw.trajectory : raw;
  const conversationId = cleanShortString(trajectory.cascadeId || raw.cascadeId || raw.conversationId || '', MAX_ID_LEN);
  const updatedAt = isoTimestamp(
    trajectory.lastModifiedTime
      || raw.lastModifiedTime
      || trajectory.updatedAt
      || raw.updatedAt
      || raw.createdAt,
  );

  const entries = [];
  const seenTurnIds = new Set();

  // Shape 1: Antigravity GetCascadeTrajectory -> generatorMetadata[].chatModel.usage
  // Read ONLY step.metadata.createdAt (never step text/messages/tool payloads).
  const steps = Array.isArray(trajectory.steps) ? trajectory.steps : [];
  const generators = Array.isArray(trajectory.generatorMetadata) ? trajectory.generatorMetadata : [];
  for (let i = 0; i < generators.length; i++) {
    const gen = generators[i];
    if (!gen || typeof gen !== 'object') continue;
    const chat = gen.chatModel && typeof gen.chatModel === 'object' ? gen.chatModel : null;
    if (!chat?.usage) continue;
    const projected = sanitizeUsageObject(chat.usage, chat);
    if (!projected) continue;
    if (!projected.timestamp) {
      let stepTs = null;
      if (Array.isArray(gen.stepIndices) && steps.length) {
        for (const si of gen.stepIndices) {
          if (!Number.isInteger(si) || si < 0 || si >= steps.length) continue;
          const candidate = isoTimestamp(steps[si]?.metadata?.createdAt);
          if (candidate && (!stepTs || candidate < stepTs)) stepTs = candidate;
        }
      }
      const genTs = isoTimestamp(gen.createdAt || gen.timestamp || chat.chatStartMetadata?.createdAt) || stepTs;
      if (genTs) projected.timestamp = genTs;
    }
    const dedupKey = projected.turnId ? `id:${projected.turnId}` : null;
    if (dedupKey) {
      if (seenTurnIds.has(dedupKey)) continue;
      seenTurnIds.add(dedupKey);
    }
    entries.push({ ...projected, turnIndex: i });
  }

  // Shape 2: Direct usage array (e.g., synthetic fixtures or flat summaries)
  if (!entries.length && Array.isArray(raw.usage)) {
    for (let i = 0; i < raw.usage.length; i++) {
      const item = raw.usage[i];
      const projected = sanitizeUsageObject(item, item);
      if (!projected) continue;
      entries.push({ ...projected, turnIndex: i });
    }
  }

  return {
    conversationId,
    updatedAt,
    entries,
  };
}

/**
 * Extract normalized usage records from a projected (or raw) trajectory.
 */
export function extractUsageRecords(input, fallbackConversationId = null, fallbackTimestamp = null, fallbackCreatedAt = null) {
  const projected = input && Array.isArray(input.entries) ? input : projectTrajectoryPayload(input);
  const convId = projected.conversationId || cleanShortString(fallbackConversationId || '', MAX_ID_LEN) || 'unknown';
  const defaultTs = projected.updatedAt || isoTimestamp(fallbackTimestamp) || new Date().toISOString();
  const createdIso = isoTimestamp(fallbackCreatedAt);
  const updatedIso = projected.updatedAt || isoTimestamp(fallbackTimestamp);
  const createdMs = createdIso ? Date.parse(createdIso) : NaN;
  const updatedMs = updatedIso ? Date.parse(updatedIso) : NaN;
  const canInterpolate = Number.isFinite(createdMs) && Number.isFinite(updatedMs) && createdMs < updatedMs && projected.entries.length > 1;
  const count = projected.entries.length;

  return projected.entries.map((entry, idx) => {
    const hasExactTimestamp = Boolean(entry.timestamp);
    let timestamp = entry.timestamp || defaultTs;
    if (!hasExactTimestamp && canInterpolate) {
      const interpMs = createdMs + Math.round(((updatedMs - createdMs) * idx) / (count - 1));
      timestamp = new Date(interpMs).toISOString();
    }
    return {
      conversationId: convId,
      turnKey: entry.turnId || `idx:${entry.turnIndex ?? idx}`,
      model: entry.model || 'unknown',
      uncachedInput: entry.uncachedInput,
      cacheRead: entry.cacheRead,
      cacheWrite: entry.cacheWrite,
      output: entry.output,
      thinking: entry.thinking,
      timestamp,
      hasExactTimestamp,
    };
  });
}
