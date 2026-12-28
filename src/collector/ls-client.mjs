// Read-only loopback RPC client for Antigravity's local language server.
// Uses ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN when provided in env, or
// discovers live local daemon metadata from ~/.gemini/antigravity/daemon/*.json.
// Never spawns ps/powershell, never touches OS keychain, and never connects to
// any non-loopback host.
import { readdir, readFile, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { extractUsageRecords, projectTrajectoryPayload } from './projector.mjs';
import { normalizeModelKey, resolveModelPricing } from '../pricing/calculator.mjs';

const LS_SERVICE = '/exa.language_server_pb.LanguageServerService/';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const UNSAFE_CTRL_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const MAX_TRAJECTORIES = 20;
const RPC_TIMEOUT_MS = 5000;

function cleanText(value, max = 96) {
  if (typeof value !== 'string') return '';
  return value.replace(UNSAFE_CTRL_RE, '').trim().slice(0, max);
}

function countOrNull(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function fractionOrNull(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Discover alive local Antigravity daemon loopback endpoints from daemon JSON metadata.
 */
export async function discoverLocalDaemons({ home = homedir(), daemonDir = null } = {}) {
  const dir = daemonDir || join(home, '.gemini', 'antigravity', 'daemon');
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const candidates = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    try {
      const [info, raw] = await Promise.all([stat(file), readFile(file, 'utf8')]);
      if (!info.isFile()) continue;
      const data = JSON.parse(raw);
      const pid = Number(data?.pid);
      const port = Number(data?.httpPort);
      const csrfToken = typeof data?.csrfToken === 'string' ? data.csrfToken.trim() : '';
      if (!Number.isSafeInteger(pid) || !isProcessAlive(pid)) continue;
      if (!Number.isSafeInteger(port) || port < 1 || port > 65535) continue;
      if (!csrfToken) continue;
      candidates.push({
        hostname: '127.0.0.1',
        port,
        csrfToken,
        pid,
        mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0,
      });
    } catch {
      // Ignore unreadable or malformed daemon metadata files.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.port - a.port);
  return candidates;
}

/**
 * Validate that an LS endpoint is strictly plain HTTP on loopback.
 */
export function assertLoopbackAddress(rawAddress) {
  const raw = String(rawAddress || '').trim();
  if (!raw) throw new Error('ANTIGRAVITY_LS_ADDRESS is empty');
  const candidate = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'http:') {
    throw new Error('Only loopback HTTP is allowed for the local language server');
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Refusing non-loopback LS address: ${parsed.hostname}`);
  }
  const port = Number(parsed.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid loopback LS port: ${parsed.port}`);
  }
  return {
    hostname: parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname.replace(/^\[|\]$/g, ''),
    port,
  };
}

function postJsonLoopback({ hostname, port, path, csrfToken, body, timeoutMs = RPC_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES }) {
  const payload = JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname,
        port,
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          ...(csrfToken ? { 'x-codeium-csrf-token': csrfToken } : {}),
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      res => {
        const chunks = [];
        let total = 0;
        let failed = false;
        res.on('data', chunk => {
          if (failed) return;
          total += chunk.length;
          if (total > maxBytes) {
            failed = true;
            req.destroy(new Error('LS response exceeds byte budget'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (failed) return;
          if (res.statusCode !== 200) {
            reject(Object.assign(new Error(`LS RPC returned HTTP ${res.statusCode}`), { status: res.statusCode }));
            return;
          }
          try {
            const text = Buffer.concat(chunks, total).toString('utf8');
            resolve(JSON.parse(text || '{}'));
          } catch {
            reject(new Error('Malformed JSON from local language server'));
          }
        });
        res.on('error', err => {
          if (!failed) reject(err);
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('LS RPC timed out')));
    req.end(payload);
  });
}

function parseIsoOrNull(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Extract only the workspace folder basename (never full filesystem paths).
 */
export function extractProjectName(workspaces) {
  if (!Array.isArray(workspaces) || !workspaces.length) return 'Unassigned';
  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'object') continue;
    const raw = ws.workspaceFolderAbsoluteUri || ws.gitRootAbsoluteUri || '';
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const stripped = raw.trim().replace(/^file:\/\//i, '').replace(/[\\/]+$/, '');
    const segment = stripped.split(/[\\/]/).pop() || '';
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {}
    const cleaned = cleanText(decoded, 64);
    if (cleaned) return cleaned;
  }
  return 'Unassigned';
}

function isGeminiModelId(id) {
  if (!id) return false;
  if (/gemini/i.test(id)) return true;
  const resolved = resolveModelPricing(id);
  return Boolean(resolved?.key?.startsWith('gemini-'));
}

function isGeminiGroup(group) {
  const labelText = `${group?.id || ''} ${group?.label || ''}`;
  if (/gemini/i.test(labelText)) return true;
  if (/claude|anthropic|gpt|openai/i.test(labelText)) return false;
  return Array.isArray(group?.models) && group.models.some(isGeminiModelId);
}

function normalizeGeminiGroupLabel(rawLabel, models = []) {
  const text = `${rawLabel || ''}`;
  if (Array.isArray(models) && models.length > 1) {
    if (/argon/i.test(text) && !/neon|hydrogen|helium|carbon/i.test(text)) {
      return 'Gemini (Argon)';
    }
    return 'Gemini';
  }
  return cleanText(rawLabel || 'Gemini', 64) || 'Gemini';
}

function extractQuotaGroups(rawQuotaSummary, rawUser) {
  const groups = [];
  const root = rawQuotaSummary?.response && typeof rawQuotaSummary.response === 'object'
    ? rawQuotaSummary.response
    : (rawQuotaSummary && typeof rawQuotaSummary === 'object' ? rawQuotaSummary : null);

  // Format A: RetrieveUserQuotaSummary style groups / buckets
  const rawGroups = Array.isArray(root?.groups) ? root.groups : [];
  if (rawGroups.length) {
    for (let i = 0; i < rawGroups.length; i++) {
      const g = rawGroups[i];
      if (!g || typeof g !== 'object') continue;
      const buckets = Array.isArray(g.buckets) ? g.buckets : [];
      const windows = {};
      for (const b of buckets) {
        if (!b || typeof b !== 'object') continue;
        const bid = cleanText(b.bucketId, 96);
        const wRaw = cleanText(b.window, 32).toLowerCase();
        const wKey = (wRaw === 'weekly' || /-weekly$/i.test(bid)) ? 'weekly'
          : (wRaw === '5h' || /-5h$/i.test(bid)) ? '5h'
          : (bid || 'default');
        const rawRem = Object.hasOwn(b, 'remainingFraction') ? b.remainingFraction : b.remaining?.remainingFraction;
        const resetAt = parseIsoOrNull(b.resetTime);
        // Proto3 omits default 0.0 on the wire; an active bucket with a resetTime and omitted fraction is exhausted.
        const frac = rawRem !== undefined
          ? fractionOrNull(rawRem)
          : (resetAt && b.disabled !== true ? 0 : null);
        windows[wKey] = {
          label: cleanText(b.displayName || (wKey === 'weekly' ? 'Weekly Limit' : wKey === '5h' ? '5-Hour Limit' : wKey), 64),
          remainingFraction: frac,
          resetAt,
        };
      }
      const primaryBucket = buckets.find(b => b && typeof b === 'object' && (b.window === '5h' || /-5h$/i.test(cleanText(b.bucketId, 96))))
        || buckets.find(b => b && typeof b === 'object' && (b.window === 'weekly' || /-weekly$/i.test(cleanText(b.bucketId, 96))))
        || buckets.find(b => b && typeof b === 'object')
        || null;
      const rawRemSource = primaryBucket && Object.hasOwn(primaryBucket, 'remainingFraction')
        ? primaryBucket.remainingFraction
        : primaryBucket?.remaining?.remainingFraction;
      const primaryResetAt = parseIsoOrNull(primaryBucket?.resetTime);
      const primaryFrac = rawRemSource !== undefined
        ? fractionOrNull(rawRemSource)
        : (primaryResetAt && primaryBucket?.disabled !== true ? 0 : null);
      const rawLabel = cleanText(g.displayName || primaryBucket?.displayName || `Group ${i + 1}`, 64);
      const id = cleanText(primaryBucket?.bucketId || rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-'), 64) || `group-${i}`;
      const candidate = {
        id,
        label: rawLabel,
        models: [],
        remainingFraction: primaryFrac,
        resetAt: primaryResetAt,
        windows,
      };
      if (isGeminiGroup(candidate)) {
        groups.push(candidate);
      }
    }
    return groups;
  }

  // Format B: GetUserStatus -> cascadeModelConfigData.clientModelConfigs[]
  const configs = Array.isArray(rawUser?.cascadeModelConfigData?.clientModelConfigs)
    ? rawUser.cascadeModelConfigData.clientModelConfigs
    : Array.isArray(rawUser?.clientModelConfigs)
      ? rawUser.clientModelConfigs
      : [];

  const byKey = new Map();
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object' || !cfg.quotaInfo) continue;
    const label = cleanText(cfg.label || cfg.modelOrAlias?.model || '', 64);
    const modelId = cleanText(cfg.modelOrAlias?.model || label, 96);
    const frac = fractionOrNull(cfg.quotaInfo.remainingFraction);
    const resetAt = parseIsoOrNull(cfg.quotaInfo.resetTime);
    const groupKey = `${frac === null ? 'na' : frac.toFixed(4)}|${resetAt || ''}`;
    let group = byKey.get(groupKey);
    if (!group) {
      group = {
        id: `quota-${byKey.size + 1}`,
        label: label || `Quota Group ${byKey.size + 1}`,
        models: [],
        remainingFraction: frac,
        resetAt,
        windows: { default: { remainingFraction: frac, resetAt } },
      };
      byKey.set(groupKey, group);
    }
    if (modelId && !group.models.includes(modelId)) group.models.push(modelId);
  }

  for (const group of byKey.values()) {
    if (!isGeminiGroup(group)) continue;
    groups.push({
      ...group,
      label: normalizeGeminiGroupLabel(group.label, group.models),
    });
  }
  return groups;
}

/**
 * Extract the live deduplicated list of Gemini model keys enabled in Antigravity.
 */
export function extractAvailableGeminiModels(rawUser) {
  const configs = Array.isArray(rawUser?.cascadeModelConfigData?.clientModelConfigs)
    ? rawUser.cascadeModelConfigData.clientModelConfigs
    : Array.isArray(rawUser?.clientModelConfigs)
      ? rawUser.clientModelConfigs
      : [];
  const seen = new Set();
  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    const label = cleanText(cfg.label || '', 96);
    const modelId = cleanText(cfg.modelOrAlias?.model || '', 96);
    const combined = `${label} ${modelId}`;
    if (/claude|anthropic|gpt|openai/i.test(combined)) continue;
    const resolved = (label ? resolveModelPricing(label)?.key : null)
      || (modelId ? resolveModelPricing(modelId)?.key : null);
    let key = resolved && resolved.startsWith('gemini-') ? resolved : null;
    if (!key && label) {
      const norm = normalizeModelKey(label);
      if (norm.startsWith('gemini-')) key = norm;
    }
    if (key) seen.add(key);
  }
  return [...seen];
}

/**
 * Sanitize GetUserStatus output, explicitly excluding email and user identity PII.
 */
export function sanitizeUserStatus(raw, rawQuotaSummary = null) {
  const user = raw?.userStatus && typeof raw.userStatus === 'object' ? raw.userStatus : raw;
  if (!user || typeof user !== 'object' || Array.isArray(user)) return null;

  const planStatus = user.planStatus && typeof user.planStatus === 'object' ? user.planStatus : null;
  const planInfo = planStatus?.planInfo && typeof planStatus.planInfo === 'object' ? planStatus.planInfo : null;
  const userTier = user.userTier && typeof user.userTier === 'object' ? user.userTier : null;

  const quotaGroups = extractQuotaGroups(rawQuotaSummary, user);
  const availableModels = extractAvailableGeminiModels(user);

  return {
    available: true,
    planName: cleanText(planInfo?.planName || planInfo?.teamsTier || '', 64) || null,
    tierName: cleanText(userTier?.name || userTier?.id || '', 64) || null,
    availablePromptCredits: countOrNull(planStatus?.availablePromptCredits),
    availableFlowCredits: countOrNull(planStatus?.availableFlowCredits),
    monthlyPromptCredits: countOrNull(planInfo?.monthlyPromptCredits),
    monthlyFlowCredits: countOrNull(planInfo?.monthlyFlowCredits),
    availableModels,
    quotaGroups,
  };
}

export class AntigravityLsClient {
  constructor({
    env = process.env,
    rpcImpl = postJsonLoopback,
    daemonDir = null,
    discoverDaemonsImpl = discoverLocalDaemons,
  } = {}) {
    this.address = env?.ANTIGRAVITY_LS_ADDRESS || '';
    this.csrfToken = env?.ANTIGRAVITY_CSRF_TOKEN || '';
    this.disableDaemonDiscovery = env?.ANTIGRAVITY_DISABLE_DAEMON_DISCOVERY === '1';
    this.showTitles = env?.AGY_HIDE_TITLES !== '1';
    this.rpcImpl = rpcImpl;
    this.daemonDir = daemonDir;
    this.discoverDaemonsImpl = discoverDaemonsImpl;
    this.cachedEndpoint = null;
    this.seenTrajectoryUpdatedAt = new Map();
  }

  _envEndpoint() {
    if (!this.address) return null;
    try {
      const ep = assertLoopbackAddress(this.address);
      return { ...ep, csrfToken: this.csrfToken };
    } catch {
      return null;
    }
  }

  async _candidateEndpoints() {
    const envEp = this._envEndpoint();
    if (envEp) return [envEp];
    if (this.disableDaemonDiscovery) return [];
    const list = [];
    if (this.cachedEndpoint) list.push(this.cachedEndpoint);
    const discovered = await this.discoverDaemonsImpl({ daemonDir: this.daemonDir }).catch(() => []);
    for (const d of discovered) {
      if (this.cachedEndpoint && this.cachedEndpoint.port === d.port && this.cachedEndpoint.csrfToken === d.csrfToken) {
        continue;
      }
      list.push(d);
    }
    return list;
  }

  async _callOnEndpoint(ep, method, body = {}) {
    return this.rpcImpl({
      hostname: ep.hostname,
      port: ep.port,
      path: LS_SERVICE + method,
      csrfToken: ep.csrfToken,
      body,
    });
  }

  async _call(method, body = {}) {
    const candidates = await this._candidateEndpoints();
    if (!candidates.length) {
      throw Object.assign(new Error('LS address unavailable'), { code: 'LS_UNAVAILABLE' });
    }
    let lastError = null;
    for (const ep of candidates) {
      try {
        const res = await this._callOnEndpoint(ep, method, body);
        this.cachedEndpoint = ep;
        return res;
      } catch (err) {
        lastError = err;
        if (this.cachedEndpoint && this.cachedEndpoint.port === ep.port) {
          this.cachedEndpoint = null;
        }
      }
    }
    throw lastError || Object.assign(new Error('LS unreachable'), { code: 'LS_UNREACHABLE' });
  }

  async getUserStatus() {
    const candidates = await this._candidateEndpoints();
    if (!candidates.length) {
      return { available: false, reason: 'missing-env', availableModels: [], quotaGroups: [] };
    }
    let lastError = null;
    for (const ep of candidates) {
      try {
        const statusRes = await this._callOnEndpoint(ep, 'GetUserStatus', {});
        const quotaRes = await this._callOnEndpoint(ep, 'RetrieveUserQuotaSummary', {}).catch(() => null);
        const sanitized = sanitizeUserStatus(statusRes, quotaRes);
        if (!sanitized) continue;
        this.cachedEndpoint = ep;
        return sanitized;
      } catch (err) {
        lastError = err;
        if (this.cachedEndpoint && this.cachedEndpoint.port === ep.port) {
          this.cachedEndpoint = null;
        }
      }
    }
    return {
      available: false,
      reason: lastError?.code === 'LS_UNAVAILABLE' ? 'missing-env' : 'unreachable',
      availableModels: [],
      quotaGroups: [],
    };
  }

  async getUsageSnapshot({ maxTrajectories = MAX_TRAJECTORIES, force = false } = {}) {
    const candidates = await this._candidateEndpoints();
    if (!candidates.length) {
      return { available: false, reason: 'missing-env', records: [], conversations: {}, activeConversationId: null };
    }
    try {
      const listRes = await this._call('GetAllCascadeTrajectories', {});
      const summaries = listRes?.trajectorySummaries && typeof listRes.trajectorySummaries === 'object'
        ? Object.entries(listRes.trajectorySummaries)
        : [];
      const sorted = summaries
        .map(([id, meta]) => ({
          id,
          updatedAt: typeof meta?.lastModifiedTime === 'string' ? meta.lastModifiedTime : '',
          createdAt: typeof meta?.createdTime === 'string' ? meta.createdTime : '',
          title: this.showTitles
            ? (cleanText(meta?.summary || '', 72) || `Session ${id.slice(0, 8)}`)
            : `Session ${id.slice(0, 8)}`,
          project: extractProjectName(meta?.workspaces),
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, Math.max(1, Math.min(maxTrajectories, 50)));

      const conversations = {};
      const toFetch = [];
      for (const item of sorted) {
        conversations[item.id] = {
          id: item.id,
          shortId: item.id.slice(0, 8),
          title: item.title,
          project: item.project,
          updatedAt: parseIsoOrNull(item.updatedAt) || null,
        };
        const prevUpdated = this.seenTrajectoryUpdatedAt.get(item.id);
        if (!force && item.updatedAt && prevUpdated === item.updatedAt) {
          continue;
        }
        toFetch.push(item);
      }

      const records = [];
      const concurrency = 4;
      let cursor = 0;
      const worker = async () => {
        while (cursor < toFetch.length) {
          const item = toFetch[cursor++];
          try {
            let trajRes = null;
            try {
              trajRes = await this._call('GetCascadeTrajectory', { cascadeId: item.id });
            } catch {
              trajRes = await this._call('GetCascadeTrajectoryGeneratorMetadata', {
                cascadeId: item.id,
                includeMessages: false,
              });
            }
            const projected = projectTrajectoryPayload(trajRes);
            records.push(...extractUsageRecords(projected, item.id, item.updatedAt, item.createdAt));
            if (item.updatedAt) this.seenTrajectoryUpdatedAt.set(item.id, item.updatedAt);
          } catch {
            // Skip individual unreadable trajectories without failing the whole snapshot.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, toFetch.length) }, () => worker()));

      return {
        available: true,
        activeConversationId: sorted[0]?.id || null,
        conversations,
        records,
      };
    } catch {
      return { available: false, reason: 'unreachable', records: [], conversations: {}, activeConversationId: null };
    }
  }
}
