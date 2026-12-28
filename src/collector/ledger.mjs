// Bounded local numeric usage ledger (atomic 0o600 writes).
// Stores ONLY numeric token counts, model names, timestamps, and opaque IDs.
// Never stores prompt/response text, emails, or credentials.
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const LEDGER_FILENAME = 'usage-ledger-v1.json';
const MAX_RECORDS = 5000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const UNSAFE_CTRL_RE = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

function cleanStr(value, max = 120) {
  if (typeof value !== 'string') return 'unknown';
  const s = value.replace(UNSAFE_CTRL_RE, '').trim().slice(0, max);
  return s || 'unknown';
}

function nonNegInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function sanitizeRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const conversationId = cleanStr(record.conversationId, 128);
  const turnKey = cleanStr(record.turnKey, 128);
  const model = cleanStr(record.model, 120);
  const uncachedInput = nonNegInt(record.uncachedInput);
  const cacheRead = nonNegInt(record.cacheRead);
  const cacheWrite = nonNegInt(record.cacheWrite);
  const output = nonNegInt(record.output);
  const thinking = nonNegInt(record.thinking);
  if (uncachedInput === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0 && thinking === 0) {
    return null;
  }
  const tsMs = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN;
  const timestamp = Number.isFinite(tsMs) && tsMs > 0 ? new Date(tsMs).toISOString() : new Date().toISOString();
  return {
    conversationId,
    turnKey,
    model,
    uncachedInput,
    cacheRead,
    cacheWrite,
    output,
    thinking,
    timestamp,
  };
}

function emptyBucket() {
  return {
    requests: 0,
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    thinking: 0,
  };
}

function addToBucket(bucket, rec) {
  bucket.requests += 1;
  bucket.uncachedInput += rec.uncachedInput;
  bucket.cacheRead += rec.cacheRead;
  bucket.cacheWrite += rec.cacheWrite;
  bucket.output += rec.output;
  bucket.thinking += rec.thinking;
}

function finalizeWindow(records) {
  const byModel = {};
  const totals = emptyBucket();
  for (const rec of records) {
    if (!byModel[rec.model]) byModel[rec.model] = emptyBucket();
    addToBucket(byModel[rec.model], rec);
    addToBucket(totals, rec);
  }
  const inputDenominator = totals.uncachedInput + totals.cacheRead;
  const cacheHitRate = inputDenominator > 0 ? totals.cacheRead / inputDenominator : null;
  return {
    totals: { ...totals, cacheHitRate },
    byModel,
  };
}

async function readBoundedFile(file) {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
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

function sanitizeConversationMeta(id, meta) {
  const cleanId = cleanStr(id, 128);
  if (!cleanId || cleanId === 'unknown') return null;
  const shortId = cleanId.slice(0, 8);
  const showTitles = process.env.AGY_HIDE_TITLES !== '1';
  const rawTitle = showTitles && typeof meta?.title === 'string'
    ? meta.title.replace(UNSAFE_CTRL_RE, '').trim().slice(0, 72)
    : '';
  const rawProject = typeof meta?.project === 'string' ? meta.project.replace(UNSAFE_CTRL_RE, '').trim().slice(0, 64) : '';
  const tsMs = typeof meta?.updatedAt === 'string' ? Date.parse(meta.updatedAt) : NaN;
  const updatedAt = Number.isFinite(tsMs) && tsMs > 0 ? new Date(tsMs).toISOString() : null;
  return {
    id: cleanId,
    shortId,
    title: rawTitle || `Session ${shortId}`,
    project: rawProject || 'Unassigned',
    updatedAt,
  };
}

export class UsageLedger {
  constructor({ dataDir = null, file = null, maxRecords = MAX_RECORDS } = {}) {
    this.file = file || (dataDir ? join(dataDir, LEDGER_FILENAME) : null);
    this.maxRecords = maxRecords;
    this.records = new Map();
    this.conversations = new Map();
    this.archivedByDay = {};
    this.loaded = false;
  }

  _key(rec) {
    return `${rec.conversationId}|${rec.turnKey}|${rec.model}`;
  }

  _archiveRecord(rec) {
    const day = typeof rec.timestamp === 'string' && rec.timestamp.length >= 10
      ? rec.timestamp.slice(0, 10)
      : 'unknown';
    if (!this.archivedByDay[day]) this.archivedByDay[day] = {};
    if (!this.archivedByDay[day][rec.model]) this.archivedByDay[day][rec.model] = emptyBucket();
    addToBucket(this.archivedByDay[day][rec.model], rec);
  }

  async _mergeFromDisk() {
    if (!this.file) return;
    try {
      const raw = await readBoundedFile(this.file);
      if (!raw) return;
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.records)) return;
      for (const item of parsed.records) {
        const clean = sanitizeRecord(item);
        if (!clean) continue;
        const key = this._key(clean);
        if (!this.records.has(key)) this.records.set(key, clean);
      }
      if (parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)) {
        for (const [id, meta] of Object.entries(parsed.conversations)) {
          const cleanMeta = sanitizeConversationMeta(id, meta);
          if (cleanMeta && !this.conversations.has(cleanMeta.id)) {
            this.conversations.set(cleanMeta.id, cleanMeta);
          }
        }
      }
      if (parsed.archivedByDay && typeof parsed.archivedByDay === 'object' && !Array.isArray(parsed.archivedByDay)) {
        for (const [day, models] of Object.entries(parsed.archivedByDay)) {
          if (!this.archivedByDay[day] && models && typeof models === 'object') {
            this.archivedByDay[day] = models;
          }
        }
      }
    } catch {
      // Missing or unreadable file on disk is ignored.
    }
  }

  async load() {
    if (!this.file) {
      this.loaded = true;
      return 0;
    }
    try {
      const raw = await readBoundedFile(this.file);
      if (!raw) {
        this.loaded = true;
        return 0;
      }
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.records)) {
        this.loaded = true;
        return 0;
      }
      this.records.clear();
      this.conversations.clear();
      this.archivedByDay = {};
      for (const item of parsed.records) {
        const clean = sanitizeRecord(item);
        if (clean) this.records.set(this._key(clean), clean);
      }
      if (parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)) {
        for (const [id, meta] of Object.entries(parsed.conversations)) {
          const cleanMeta = sanitizeConversationMeta(id, meta);
          if (cleanMeta) this.conversations.set(cleanMeta.id, cleanMeta);
        }
      }
      if (parsed.archivedByDay && typeof parsed.archivedByDay === 'object' && !Array.isArray(parsed.archivedByDay)) {
        this.archivedByDay = parsed.archivedByDay;
      }
      this._prune();
    } catch {
      // Missing or corrupted ledger starts fresh without crashing.
    }
    this.loaded = true;
    return this.records.size;
  }

  _prune() {
    if (this.records.size > this.maxRecords) {
      const sorted = [...this.records.entries()].sort((a, b) => a[1].timestamp.localeCompare(b[1].timestamp));
      const dropCount = sorted.length - this.maxRecords;
      for (let i = 0; i < dropCount; i++) {
        this._archiveRecord(sorted[i][1]);
        this.records.delete(sorted[i][0]);
      }
    }
    const activeIds = new Set([...this.records.values()].map(r => r.conversationId));
    for (const id of this.conversations.keys()) {
      if (!activeIds.has(id)) this.conversations.delete(id);
    }
  }

  async record(items, conversations = null) {
    if (!this.loaded) await this.load();
    let changed = 0;
    for (const item of Array.isArray(items) ? items : []) {
      const clean = sanitizeRecord(item);
      if (!clean) continue;
      const key = this._key(clean);
      const prev = this.records.get(key);
      if (prev && item?.hasExactTimestamp !== true) {
        clean.timestamp = prev.timestamp;
      }
      if (!prev || JSON.stringify(prev) !== JSON.stringify(clean)) {
        this.records.set(key, clean);
        changed++;
      }
    }
    if (conversations && typeof conversations === 'object' && !Array.isArray(conversations)) {
      for (const [id, meta] of Object.entries(conversations)) {
        const cleanMeta = sanitizeConversationMeta(id, meta);
        if (!cleanMeta) continue;
        const prev = this.conversations.get(cleanMeta.id);
        if (!prev || JSON.stringify(prev) !== JSON.stringify(cleanMeta)) {
          this.conversations.set(cleanMeta.id, cleanMeta);
          changed++;
        }
      }
    }
    if (changed > 0) {
      this._prune();
      await this.save();
    }
    return changed;
  }

  async save() {
    if (!this.file) return;
    await this._mergeFromDisk();
    this._prune();
    await mkdir(dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    const payload = {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      conversations: Object.fromEntries(this.conversations.entries()),
      archivedByDay: this.archivedByDay,
      records: [...this.records.values()],
    };
    try {
      await writeFile(temp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, this.file);
    } catch (err) {
      await unlink(temp).catch(() => {});
      throw err;
    }
  }

  summarize({ activeConversationId = null, now = Date.now() } = {}) {
    const all = [...this.records.values()];
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    const todayStartMs = todayStart.getTime();
    const weekStartMs = now - 7 * 24 * 60 * 60 * 1000;

    let sessionId = activeConversationId;
    if (!sessionId && all.length) {
      sessionId = all.reduce((latest, rec) => (rec.timestamp > latest.timestamp ? rec : latest)).conversationId;
    }

    const sessionRecords = sessionId ? all.filter(r => r.conversationId === sessionId) : [];
    const todayRecords = all.filter(r => Date.parse(r.timestamp) >= todayStartMs);
    const weekRecords = all.filter(r => Date.parse(r.timestamp) >= weekStartMs);

    const convGroups = new Map();
    const projGroups = new Map();
    for (const rec of all) {
      const cid = rec.conversationId;
      let conv = convGroups.get(cid);
      if (!conv) {
        const meta = this.conversations.get(cid);
        conv = {
          conversationId: cid,
          shortId: meta?.shortId || cid.slice(0, 8),
          title: meta?.title || `Session ${cid.slice(0, 8)}`,
          project: meta?.project || 'Unassigned',
          updatedAt: meta?.updatedAt || rec.timestamp,
          records: [],
        };
        convGroups.set(cid, conv);
      }
      if (rec.timestamp && (!conv.updatedAt || rec.timestamp > conv.updatedAt)) {
        conv.updatedAt = rec.timestamp;
      }
      conv.records.push(rec);

      const projName = conv.project || 'Unassigned';
      let proj = projGroups.get(projName);
      if (!proj) {
        proj = { project: projName, conversationIds: new Set(), records: [] };
        projGroups.set(projName, proj);
      }
      proj.conversationIds.add(cid);
      proj.records.push(rec);
    }

    const byConversation = [...convGroups.values()].map(c => ({
      conversationId: c.conversationId,
      shortId: c.shortId,
      title: c.title,
      project: c.project,
      updatedAt: c.updatedAt,
      records: c.records,
      ...finalizeWindow(c.records),
    }));

    const byProject = [...projGroups.values()].map(p => ({
      project: p.project,
      conversationCount: p.conversationIds.size,
      records: p.records,
      ...finalizeWindow(p.records),
    }));

    const activeConversation = sessionId
      ? (this.conversations.get(sessionId) || {
          id: sessionId,
          shortId: sessionId.slice(0, 8),
          title: `Session ${sessionId.slice(0, 8)}`,
          project: 'Unassigned',
          updatedAt: null,
        })
      : null;

    return {
      recordCount: all.length,
      activeConversationId: sessionId || null,
      activeConversation,
      session: { ...finalizeWindow(sessionRecords), records: sessionRecords },
      today: { ...finalizeWindow(todayRecords), records: todayRecords },
      last7Days: { ...finalizeWindow(weekRecords), records: weekRecords },
      allTime: { ...finalizeWindow(all), records: all },
      archivedByDay: this.archivedByDay,
      byConversation,
      byProject,
    };
  }
}
