// Safe, bounded synchronization of official Google AI pricing documentation.
// Fetches only pinned anonymous HTTPS pages on aistudio.google.com and ai.google.dev,
// parses both Markdown and HTML pricing tables, validates every rule fail-closed,
// and caches atomically with 0o600 permissions.
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  EXCLUDED_MEDIA_MODEL_RE,
  normalizeModelKey,
  sanitizePricingRule,
} from './calculator.mjs';

export const PRIMARY_PRICING_URL = 'https://aistudio.google.com/docs/pricing';
export const SECONDARY_PRICING_URL = 'https://ai.google.dev/gemini-api/docs/pricing';
export const ALLOWED_PRICING_PATHS = new Map([
  ['aistudio.google.com', '/docs/pricing'],
  ['ai.google.dev', '/gemini-api/docs/pricing'],
]);

export const MAX_PRICING_DOC_BYTES = 512 * 1024;
export const MAX_CACHE_BYTES = 64 * 1024;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 2;
export const MIN_VALID_CATALOG_MODELS = 4;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const BASE_RETRY_MS = 15 * 60 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
const CACHE_FILENAME = 'pricing-catalog-v1.json';
const OVERRIDES_FILENAME = 'pricing-overrides.json';

const STORAGE_OR_NON_TOKEN_RE = /storage price|per hour|per image|per 10s|per 1,000|\/min\b|requests? per/i;
const MONTHS = new Map([
  ['january', '01'], ['february', '02'], ['march', '03'], ['april', '04'],
  ['may', '05'], ['june', '06'], ['july', '07'], ['august', '08'],
  ['september', '09'], ['october', '10'], ['november', '11'], ['december', '12'],
]);

function codedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/**
 * Enforce strict HTTPS host and path allowlist for official Google AI pricing docs.
 */
export function assertSafePricingUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw codedError('INVALID_URL', 'Invalid pricing URL');
  }
  if (parsed.protocol !== 'https:') {
    throw codedError('UNSAFE_PROTOCOL', 'Pricing URL must use HTTPS');
  }
  const host = parsed.hostname.toLowerCase();
  const allowedPrefix = ALLOWED_PRICING_PATHS.get(host);
  if (!allowedPrefix || parsed.port !== '' || parsed.username !== '' || parsed.password !== '') {
    throw codedError('UNSAFE_HOST', 'Pricing URL host is not allowlisted');
  }
  if (!parsed.pathname.startsWith(allowedPrefix)) {
    throw codedError('UNSAFE_PATH', 'Pricing URL path is not allowlisted');
  }
  return parsed.toString();
}

function decodeHtmlText(raw) {
  return String(raw || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|li|div)>/gi, '\n')
    .replace(/<\/?[a-z][a-z0-9]*(?:\s[^>]*)?>/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#36;/g, '$')
    .replace(/\\+/g, '\n');
}

function parseMonthDayYear(text) {
  const m = String(text || '').match(
    /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2}),\s*(20\d{2})\b/i,
  );
  if (!m) return null;
  const month = MONTHS.get(m[1].toLowerCase());
  const day = Number(m[2]);
  const year = Number(m[3]);
  if (!month || !Number.isInteger(day) || day < 1 || day > 31) return null;
  const iso = `${year}-${month}-${String(day).padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

function parseTokenThreshold(text) {
  const m = String(text || '').match(/>\s*(\d+(?:\.\d+)?)\s*([km])\b/i);
  if (!m) return null;
  const n = Number(m[1]);
  const mult = m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000;
  const tokens = Math.round(n * mult);
  return Number.isSafeInteger(tokens) && tokens >= 10_000 && tokens <= 10_000_000 ? tokens : null;
}

function parseUsdRate(clause) {
  const m = String(clause || '').match(/\$(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function parseRateCell(rawCell, { isCache = false } = {}) {
  const decoded = decodeHtmlText(rawCell);
  const trimmed = decoded.replace(/\s+/g, ' ').trim();
  if (!trimmed || /^not (?:available|applicable)\b/i.test(trimmed)) {
    return isCache ? { base: 0 } : null;
  }

  const clauses = decoded
    .split(/\r?\n|(?<=\.)\s+(?=\$)/)
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let base = null;
  let longAt = null;
  let longRate = null;
  let scheduledFrom = null;
  let scheduledRate = null;

  for (const clause of clauses) {
    if (STORAGE_OR_NON_TOKEN_RE.test(clause)) continue;
    if (/\(audio\)/i.test(clause) && !/\btext\b/i.test(clause)) continue;
    const rate = parseUsdRate(clause);
    if (rate === null) continue;

    if (/\bstarting\b/i.test(clause)) {
      const iso = parseMonthDayYear(clause);
      if (iso && scheduledRate === null) {
        scheduledFrom = iso;
        scheduledRate = rate;
        continue;
      }
    }
    if (/prompts?\s*>/i.test(clause)) {
      const threshold = parseTokenThreshold(clause);
      if (threshold !== null && longRate === null) {
        longAt = threshold;
        longRate = rate;
        continue;
      }
    }
    if (base === null) base = rate;
  }

  if (base === null) return isCache ? { base: 0 } : null;
  return {
    base,
    ...(longAt !== null && longRate !== null ? { longAt, longRate } : {}),
    ...(scheduledFrom !== null && scheduledRate !== null ? { scheduledFrom, scheduledRate } : {}),
  };
}

function extractFirstStandardTable(section) {
  const tableMatch = section.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) return null;
  const beforeTable = section.slice(0, tableMatch.index);
  const lastLines = beforeTable.split(/\r?\n/).map(l => decodeHtmlText(l).trim()).filter(Boolean).slice(-3).join(' ');
  if (/\b(?:batch|flex|priority)\b/i.test(lastLines) && !/\bstandard\b/i.test(lastLines)) return null;

  const rows = [];
  for (const trMatch of tableMatch[1].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const cellMatch of trMatch[1].matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
      cells.push(cellMatch[1]);
    }
    if (cells.length >= 2) rows.push(cells);
  }
  return rows.length ? rows : null;
}

function splitMarkdownSections(doc) {
  return doc
    .split(/\r?\n(?=##\s)/)
    .map(section => {
      const nl = section.indexOf('\n');
      const heading = (nl === -1 ? section : section.slice(0, nl)).trim();
      const m = heading.match(/^##\s+(.+?)(?:\s*\{#([^}]+)\})?\s*$/);
      if (!m) return null;
      return {
        title: m[1].replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim(),
        anchor: (m[2] || '').trim().toLowerCase(),
        body: section,
      };
    })
    .filter(Boolean);
}

function splitHtmlSections(doc) {
  const parts = [];
  const headingRe = /<h2\b([^>]*)>([\s\S]*?)<\/h2>/gi;
  const matches = [...doc.matchAll(headingRe)];
  for (let i = 0; i < matches.length; i++) {
    const attrs = matches[i][1] || '';
    const idMatch = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
    const title = decodeHtmlText(matches[i][2]).replace(/\s+/g, ' ').trim();
    const start = matches[i].index;
    const end = i + 1 < matches.length ? matches[i + 1].index : doc.length;
    parts.push({
      title,
      anchor: (idMatch ? idMatch[1] : '').trim().toLowerCase(),
      body: doc.slice(start, end),
    });
  }
  return parts;
}

function extractSlugs(intro) {
  const slugs = [];
  for (const m of intro.matchAll(/`([a-z0-9][a-z0-9._-]+)`/gi)) {
    const slug = m[1].toLowerCase();
    if (/^gemini-/i.test(slug) && !EXCLUDED_MEDIA_MODEL_RE.test(slug)) slugs.push(slug);
  }
  for (const m of intro.matchAll(/<code\b[^>]*>\s*([a-z0-9][a-z0-9._-]+)\s*<\/code>/gi)) {
    const slug = m[1].toLowerCase();
    if (/^gemini-/i.test(slug) && !EXCLUDED_MEDIA_MODEL_RE.test(slug)) slugs.push(slug);
  }
  return [...new Set(slugs)];
}

/**
 * Parse official Google AI pricing documentation in either Markdown or HTML format.
 * Extracts standard paid-tier input, output, context-caching, long-context, and
 * scheduled cutover rates for Gemini chat/text models.
 */
export function parseGooglePricingDocument(document) {
  if (typeof document !== 'string' || !document || document.length > MAX_PRICING_DOC_BYTES) {
    return [];
  }

  const isHtml = /<h2\b/i.test(document);
  const sections = isHtml ? splitHtmlSections(document) : splitMarkdownSections(document);
  const entries = [];
  const seenKeys = new Set();

  for (const { title, anchor, body } of sections) {
    if (!/^gemini\b/i.test(title) && !/^gemini-/i.test(anchor)) continue;
    if (EXCLUDED_MEDIA_MODEL_RE.test(title.toLowerCase()) || EXCLUDED_MEDIA_MODEL_RE.test(anchor)) continue;

    const rows = extractFirstStandardTable(body);
    if (!rows) continue;

    const headerCells = rows[0].map(cell => decodeHtmlText(cell).replace(/\s+/g, ' ').trim());
    let paidCol = headerCells.findIndex(h => /paid tier/i.test(h));
    if (paidCol < 0) paidCol = headerCells.length >= 3 ? 2 : 1;

    const findRow = re => rows.find(cells => re.test(decodeHtmlText(cells[0]).replace(/\s+/g, ' ').trim()));
    const inputRow = findRow(/^input price\b/i);
    const outputRow = findRow(/^output price\b/i);
    const cacheRow = findRow(/^context caching price\b/i);
    if (!inputRow || !outputRow) continue;

    const inputParsed = parseRateCell(inputRow[paidCol] ?? inputRow[inputRow.length - 1]);
    const outputParsed = parseRateCell(outputRow[paidCol] ?? outputRow[outputRow.length - 1]);
    if (!inputParsed || !outputParsed) continue;
    const cacheParsed = cacheRow
      ? parseRateCell(cacheRow[paidCol] ?? cacheRow[cacheRow.length - 1], { isCache: true })
      : { base: 0 };

    const tablePos = body.search(/<table\b/i);
    const intro = body.slice(0, tablePos > 0 ? Math.min(tablePos, 1200) : 1200);
    const slugs = extractSlugs(intro);

    const canonicalKey = normalizeModelKey(slugs[0] || anchor || title);
    if (!canonicalKey || seenKeys.has(canonicalKey)) continue;

    const matchKeys = [];
    for (const candidate of [...slugs, anchor, title]) {
      const norm = normalizeModelKey(candidate);
      if (!norm) continue;
      matchKeys.push(norm);
    }

    const candidateRule = {
      key: canonicalKey,
      matchKeys,
      input: inputParsed.base,
      cacheRead: cacheParsed?.base ?? 0,
      cacheWrite: 0,
      output: outputParsed.base,
    };

    const longAt = inputParsed.longAt ?? outputParsed.longAt ?? cacheParsed?.longAt ?? null;
    if (longAt !== null && (inputParsed.longRate !== undefined || outputParsed.longRate !== undefined)) {
      candidateRule.longAt = longAt;
      candidateRule.long = {
        input: inputParsed.longRate ?? inputParsed.base,
        cacheRead: cacheParsed?.longRate ?? cacheParsed?.base ?? 0,
        cacheWrite: 0,
        output: outputParsed.longRate ?? outputParsed.base,
      };
    }

    const scheduledFrom = inputParsed.scheduledFrom || outputParsed.scheduledFrom || cacheParsed?.scheduledFrom || null;
    if (scheduledFrom && (inputParsed.scheduledRate !== undefined || outputParsed.scheduledRate !== undefined)) {
      candidateRule.scheduledFrom = scheduledFrom;
      candidateRule.scheduled = {
        input: inputParsed.scheduledRate ?? inputParsed.base,
        cacheRead: cacheParsed?.scheduledRate ?? cacheParsed?.base ?? 0,
        cacheWrite: 0,
        output: outputParsed.scheduledRate ?? outputParsed.base,
      };
    }

    const sanitized = sanitizePricingRule(candidateRule);
    if (!sanitized) continue;
    seenKeys.add(sanitized.key);
    entries.push(sanitized);
  }

  return entries;
}

async function readBoundedText(response, maxBytes = MAX_PRICING_DOC_BYTES) {
  const contentLength = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw codedError('RESPONSE_TOO_LARGE', 'Pricing document exceeds byte budget');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw codedError('RESPONSE_TOO_LARGE', 'Pricing document exceeds byte budget');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw codedError('RESPONSE_TOO_LARGE', 'Pricing document exceeds byte budget');
  }
  return buf.toString('utf8');
}

async function fetchSinglePricingUrl(url, { fetchImpl, timeoutMs, maxBytes }) {
  let currentUrl = assertSafePricingUrl(url);
  let response = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    response = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: {
        Accept: 'text/markdown, text/plain;q=0.9, text/html;q=0.8',
      },
      ...(signal ? { signal } : {}),
    });

    const status = Number(response?.status || 0);
    if (status >= 300 && status < 400) {
      const location = response.headers?.get?.('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw codedError('UNSAFE_REDIRECT', 'Too many or empty redirects');
      }
      currentUrl = assertSafePricingUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (status !== 200) {
      throw codedError('HTTP_ERROR', `Unexpected HTTP status ${status}`, { status });
    }
    break;
  }

  const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
  if (contentType && !/^text\/(?:markdown|plain|html)\b/.test(contentType)) {
    throw codedError('UNEXPECTED_CONTENT_TYPE', 'Unexpected pricing content type');
  }

  const body = await readBoundedText(response, maxBytes);
  const models = parseGooglePricingDocument(body);
  if (models.length < MIN_VALID_CATALOG_MODELS) {
    throw codedError('INSUFFICIENT_MODELS', 'Parsed pricing catalog failed minimum model count check');
  }
  return { sourceUrl: currentUrl, models };
}

/**
 * Fetch and parse official Google AI pricing docs, trying primary then secondary URL.
 */
export async function fetchOfficialGeminiPricing({
  urls = [PRIMARY_PRICING_URL, SECONDARY_PRICING_URL],
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  maxBytes = MAX_PRICING_DOC_BYTES,
} = {}) {
  if (typeof fetchImpl !== 'function') {
    throw codedError('FETCH_UNAVAILABLE', 'Fetch API unavailable');
  }
  const candidates = Array.isArray(urls) && urls.length ? urls : [PRIMARY_PRICING_URL, SECONDARY_PRICING_URL];
  let lastError = null;
  for (const url of candidates) {
    try {
      return await fetchSinglePricingUrl(url, { fetchImpl, timeoutMs, maxBytes });
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || codedError('FETCH_ERROR', 'All official pricing URLs failed');
}

async function readBoundedFile(file, maxBytes = MAX_CACHE_BYTES) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      throw codedError('CACHE_TOO_LARGE', 'Pricing cache exceeds read budget');
    }
    const buf = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buf, offset, info.size - offset, null);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buf.subarray(0, offset).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function atomicWriteJson(file, payload) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, file);
  } catch (err) {
    await unlink(temp).catch(() => {});
    throw err;
  }
}

/**
 * Manages cached and passively refreshed official Google AI pricing rules
 * plus optional read-only user overrides. Always fails closed without
 * disrupting callers.
 */
export class PricingCatalog {
  constructor({
    dataDir = null,
    file = null,
    overridesFile = null,
    urls = [PRIMARY_PRICING_URL, SECONDARY_PRICING_URL],
    fetchImpl = globalThis.fetch,
    now = Date.now,
    ttlMs = DEFAULT_TTL_MS,
    retryMs = BASE_RETRY_MS,
  } = {}) {
    this.file = file || (dataDir ? join(dataDir, CACHE_FILENAME) : null);
    this.overridesFile = overridesFile || (dataDir ? join(dataDir, OVERRIDES_FILENAME) : null);
    this.urls = urls;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.ttlMs = ttlMs;
    this.retryMs = retryMs;
    this.liveRules = [];
    this.overrides = [];
    this.sourceUrl = PRIMARY_PRICING_URL;
    this.fetchedAt = 0;
    this.lastFailureAt = 0;
    this.failures = 0;
    this.lastError = null;
    this.pending = null;
  }

  getLiveRules() {
    return this.liveRules;
  }

  getOverrides() {
    return this.overrides;
  }

  status() {
    const now = this.now();
    const ageMs = this.fetchedAt > 0 ? Math.max(0, now - this.fetchedAt) : null;
    const isFresh = ageMs !== null && ageMs < this.ttlMs;
    return {
      schemaVersion: 1,
      sourceUrl: this.sourceUrl,
      liveModelCount: this.liveRules.length,
      overrideCount: this.overrides.length,
      fetchedAt: this.fetchedAt > 0 ? new Date(this.fetchedAt).toISOString() : null,
      ageMs,
      ttlMs: this.ttlMs,
      isFresh,
      mode: this.liveRules.length > 0 ? 'live' : 'fallback',
      lastError: this.lastError,
    };
  }

  async loadOverrides() {
    if (!this.overridesFile) return 0;
    try {
      const raw = await readBoundedFile(this.overridesFile, MAX_CACHE_BYTES);
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
      this.overrides = list.map(item => sanitizePricingRule(item, { allowAnyProvider: true })).filter(Boolean);
      return this.overrides.length;
    } catch {
      return 0;
    }
  }

  async load() {
    await this.loadOverrides();
    if (!this.file) return 0;
    try {
      const raw = await readBoundedFile(this.file, MAX_CACHE_BYTES);
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.models)) return 0;
      const valid = parsed.models.map(item => sanitizePricingRule(item)).filter(Boolean);
      if (valid.length < MIN_VALID_CATALOG_MODELS) return 0;
      this.liveRules = valid;
      if (typeof parsed.sourceUrl === 'string') {
        try { this.sourceUrl = assertSafePricingUrl(parsed.sourceUrl); } catch {}
      }
      const savedMs = typeof parsed.fetchedAt === 'string' ? Date.parse(parsed.fetchedAt) : NaN;
      if (Number.isFinite(savedMs) && savedMs > 0) this.fetchedAt = savedMs;
      return valid.length;
    } catch {
      return 0;
    }
  }

  async sync({ force = false } = {}) {
    if (this.pending) return this.pending;
    const now = this.now();
    if (!force) {
      if (this.liveRules.length > 0 && this.fetchedAt > 0 && now - this.fetchedAt < this.ttlMs) {
        return { synced: false, skipped: 'fresh', loadedCount: this.liveRules.length, sourceUrl: this.sourceUrl };
      }
      if (this.failures > 0 && this.lastFailureAt > 0) {
        const backoff = Math.min(MAX_RETRY_MS, this.retryMs * (2 ** Math.min(this.failures - 1, 4)));
        if (now - this.lastFailureAt < backoff) {
          return { synced: false, skipped: 'backoff', loadedCount: this.liveRules.length, sourceUrl: this.sourceUrl };
        }
      }
    }

    this.pending = (async () => {
      try {
        const { sourceUrl, models } = await fetchOfficialGeminiPricing({
          urls: this.urls,
          fetchImpl: this.fetchImpl,
        });
        const ts = this.now();
        this.liveRules = models;
        this.sourceUrl = sourceUrl;
        this.fetchedAt = ts;
        this.failures = 0;
        this.lastFailureAt = 0;
        this.lastError = null;
        if (this.file) {
          await atomicWriteJson(this.file, {
            schemaVersion: 1,
            sourceUrl,
            fetchedAt: new Date(ts).toISOString(),
            ttlMs: this.ttlMs,
            models,
          }).catch(() => {});
        }
        return { synced: true, loadedCount: models.length, sourceUrl };
      } catch (err) {
        this.failures++;
        this.lastFailureAt = this.now();
        this.lastError =
          (typeof err?.code === 'string' && err.code) ||
          (typeof err?.cause?.code === 'string' && err.cause.code) ||
          (err?.name === 'TimeoutError' ? 'TIMEOUT' : 'FETCH_ERROR');
        return { synced: false, error: this.lastError, loadedCount: this.liveRules.length, sourceUrl: this.sourceUrl };
      } finally {
        this.pending = null;
      }
    })();

    return this.pending;
  }
}
