import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PRIMARY_PRICING_URL,
  SECONDARY_PRICING_URL,
  assertSafePricingUrl,
  parseGooglePricingDocument,
  fetchOfficialGeminiPricing,
  PricingCatalog,
  MAX_PRICING_DOC_BYTES,
} from '../src/pricing/catalog.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MD_FIXTURE = await readFile(join(HERE, 'fixtures', 'gemini-pricing-aistudio.md'), 'utf8');
const HTML_FIXTURE = await readFile(join(HERE, 'fixtures', 'gemini-pricing-aidev.html'), 'utf8');

function mockResponse(body, { status = 200, contentType = 'text/markdown', location = null } = {}) {
  const headers = new Map();
  if (contentType) headers.set('content-type', contentType);
  if (location) headers.set('location', location);
  return {
    status,
    headers: { get: k => headers.get(String(k).toLowerCase()) ?? null },
    async arrayBuffer() {
      const buf = Buffer.from(body, 'utf8');
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  };
}

test('parses Markdown pricing fixture with cache, long-context, and scheduled cutover', () => {
  const models = parseGooglePricingDocument(MD_FIXTURE);
  assert.equal(models.length, 4);

  const neon = models.find(m => m.key === 'gemini-4-neon');
  assert.ok(neon);
  assert.equal(neon.input, 3.25);
  assert.equal(neon.cacheRead, 0.16);
  assert.equal(neon.output, 16.0);

  const pro = models.find(m => m.key === 'gemini-3.1-pro');
  assert.ok(pro);
  assert.equal(pro.longAt, 200_000);
  assert.equal(pro.long.input, 4.0);
  assert.equal(pro.long.cacheRead, 0.4);
  assert.equal(pro.long.output, 18.0);

  const flash38 = models.find(m => m.key === 'gemini-3.8-flash');
  assert.ok(flash38);
  assert.equal(flash38.scheduledFrom, '2027-01-01');
  assert.equal(flash38.scheduled.input, 1.5);
  assert.equal(flash38.scheduled.output, 7.5);

  // Media models must be excluded
  assert.equal(models.some(m => /image|tts/.test(m.key)), false);
});

test('parses HTML pricing fixture from ai.google.dev', () => {
  const models = parseGooglePricingDocument(HTML_FIXTURE);
  assert.equal(models.length, 4);
  const neon = models.find(m => m.key === 'gemini-4-neon');
  assert.equal(neon.input, 3.1);
  assert.equal(neon.cacheRead, 0.155);
  assert.equal(neon.output, 15.5);
  assert.equal(models.some(m => /tts/.test(m.key)), false);
});

test('assertSafePricingUrl strictly enforces HTTPS allowlist', () => {
  assert.equal(assertSafePricingUrl(PRIMARY_PRICING_URL), PRIMARY_PRICING_URL);
  assert.equal(assertSafePricingUrl(SECONDARY_PRICING_URL), SECONDARY_PRICING_URL);
  assert.throws(() => assertSafePricingUrl('http://aistudio.google.com/docs/pricing'), /HTTPS/i);
  assert.throws(() => assertSafePricingUrl('https://evil.example/docs/pricing'), /not allowlisted/i);
  assert.throws(() => assertSafePricingUrl('https://aistudio.google.com/other'), /path/i);
  assert.throws(() => assertSafePricingUrl('https://user:pass@aistudio.google.com/docs/pricing'), /not allowlisted/i);
  assert.throws(() => assertSafePricingUrl('https://aistudio.google.com:8443/docs/pricing'), /not allowlisted/i);
});

test('rejects off-origin redirect and oversized response', async () => {
  await assert.rejects(
    () => fetchOfficialGeminiPricing({
      urls: [PRIMARY_PRICING_URL],
      fetchImpl: async () => mockResponse('', { status: 302, location: 'https://evil.example/steal' }),
    }),
    err => err.code === 'UNSAFE_HOST',
  );

  const huge = 'x'.repeat(MAX_PRICING_DOC_BYTES + 10);
  await assert.rejects(
    () => fetchOfficialGeminiPricing({
      urls: [PRIMARY_PRICING_URL],
      fetchImpl: async () => mockResponse(huge, { contentType: 'text/markdown' }),
    }),
    err => err.code === 'RESPONSE_TOO_LARGE',
  );
});

test('falls back from primary URL to secondary URL', async () => {
  const seen = [];
  const res = await fetchOfficialGeminiPricing({
    fetchImpl: async url => {
      seen.push(url);
      if (url === PRIMARY_PRICING_URL) return mockResponse('Server error', { status: 503 });
      return mockResponse(HTML_FIXTURE, { contentType: 'text/html; charset=utf-8' });
    },
  });
  assert.deepEqual(seen, [PRIMARY_PRICING_URL, SECONDARY_PRICING_URL]);
  assert.equal(res.sourceUrl, SECONDARY_PRICING_URL);
  assert.equal(res.models.length, 4);
});

test('PricingCatalog persists atomically (0o600), respects TTL, and fails closed offline', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-catalog-'));
  try {
    let clock = Date.parse('2026-12-26T12:00:00Z');
    const catalog = new PricingCatalog({
      dataDir: dir,
      now: () => clock,
      fetchImpl: async () => mockResponse(MD_FIXTURE, { contentType: 'text/markdown' }),
    });

    const first = await catalog.sync();
    assert.equal(first.synced, true);
    assert.equal(first.loadedCount, 4);
    assert.equal(catalog.status().mode, 'live');

    if (process.platform !== 'win32') {
      const info = await stat(join(dir, 'pricing-catalog-v1.json'));
      assert.equal(info.mode & 0o777, 0o600);
    }

    // Still fresh -> skipped
    const skipped = await catalog.sync();
    assert.equal(skipped.synced, false);
    assert.equal(skipped.skipped, 'fresh');

    // Force sync while offline -> fails closed and keeps existing live cache
    clock += 1000;
    const offline = new PricingCatalog({
      dataDir: dir,
      now: () => clock,
      fetchImpl: async () => {
        throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
      },
    });
    assert.equal(await offline.load(), 4);
    const failed = await offline.sync({ force: true });
    assert.equal(failed.synced, false);
    assert.equal(offline.getLiveRules().length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PricingCatalog surfaces nested fetch cause error codes', async () => {
  const catalog = new PricingCatalog({
    fetchImpl: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' } });
    },
  });
  const res = await catalog.sync({ force: true });
  assert.equal(res.synced, false);
  assert.equal(res.error, 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY');
  assert.equal(catalog.status().lastError, 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY');
});
