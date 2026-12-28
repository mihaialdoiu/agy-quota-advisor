import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeModelKey,
  sanitizePricingRule,
  resolveModelPricing,
  calculateTokenCost,
  aggregateModelsCost,
  formatUsd,
} from '../src/pricing/calculator.mjs';

test('normalizes effort, preview, and version aliases cleanly', () => {
  assert.equal(normalizeModelKey('models/gemini-3_1-pro-preview'), 'gemini-3.1-pro');
  assert.equal(normalizeModelKey('Gemini 4 Neon (High)'), 'gemini-4-neon');
  assert.equal(normalizeModelKey('gemini-4-hydrogen-medium@default'), 'gemini-4-hydrogen');
});

test('resolution precedence is override > live > fallback', () => {
  const liveRules = [
    { key: 'gemini-4-neon', matchKeys: ['gemini-4-neon'], input: 3.5, cacheRead: 0.175, cacheWrite: 0, output: 17.5 },
  ];
  const overrides = [
    { key: 'gemini-4-neon', matchKeys: ['gemini-4-neon'], input: 1.0, cacheRead: 0.05, cacheWrite: 0, output: 5.0 },
  ];

  // Live beats bundled fallback (fallback is 3.0 / 15.0)
  const fromLive = resolveModelPricing('gemini-4-neon', { liveRules, date: '2026-12-26' });
  assert.equal(fromLive.source, 'live');
  assert.equal(fromLive.input, 3.5);

  // Override beats live
  const fromOverride = resolveModelPricing('gemini-4-neon', { overrides, liveRules, date: '2026-12-26' });
  assert.equal(fromOverride.source, 'override');
  assert.equal(fromOverride.input, 1.0);

  // Non-Gemini models and unrelated orchestrator names are excluded
  assert.equal(resolveModelPricing('claude-sonnet-5.5', { liveRules, date: '2026-12-26' }), null);
  assert.equal(resolveModelPricing('gpt-5.4', { liveRules, date: '2026-12-26' }), null);
  assert.equal(resolveModelPricing('my-orchestrator-v2', { liveRules, date: '2026-12-26' }), null);

  // Display name with effort suffix resolves cleanly
  const neonMedium = resolveModelPricing('Gemini Neon (Medium)', { liveRules, date: '2026-12-26' });
  assert.equal(neonMedium.source, 'live');
  assert.equal(neonMedium.key, 'gemini-4-neon');

  // Gemini model absent from liveRules falls back to bundled snapshot
  const fromFallback = resolveModelPricing('gemini-2.5-pro', { liveRules, date: '2026-12-26' });
  assert.equal(fromFallback.source, 'fallback');
  assert.equal(fromFallback.input, 1.25);
});

test('applies cache-read discount, long-context tier, and scheduled cutover', () => {
  // Standard vs >200k long-context on Gemini 3.1 Pro
  const std = calculateTokenCost('gemini-3.1-pro', {
    uncachedInput: 100_000,
    cacheRead: 50_000,
    output: 10_000,
    requests: 1,
  }, { date: '2026-12-26' });
  assert.equal(std.tierUsed, 'standard');
  // 0.1M * 2 + 0.05M * 0.2 + 0.01M * 12 = 0.2 + 0.01 + 0.12 = 0.33
  assert.ok(Math.abs(std.totalUsd - 0.33) < 1e-9);

  const lng = calculateTokenCost('gemini-3.1-pro', {
    uncachedInput: 250_000,
    cacheRead: 0,
    output: 10_000,
    requests: 1,
  }, { date: '2026-12-26' });
  assert.equal(lng.tierUsed, 'long');
  // 0.25M * 4 + 0.01M * 18 = 1.0 + 0.18 = 1.18
  assert.ok(Math.abs(lng.totalUsd - 1.18) < 1e-9);

  // Scheduled cutover on Gemini 3.8 Flash (2027-01-01)
  const before = calculateTokenCost('gemini-3.8-flash', { uncachedInput: 1_000_000, output: 0 }, { date: '2026-12-31' });
  const after = calculateTokenCost('gemini-3.8-flash', { uncachedInput: 1_000_000, output: 0 }, { date: '2027-01-01' });
  assert.equal(before.totalUsd, 0.75);
  assert.equal(after.totalUsd, 1.5);
});

test('rejects invalid pricing rules and aggregates mixed buckets safely', () => {
  assert.equal(sanitizePricingRule({ key: 'gemini-bad', input: -1, output: 5 }), null);
  assert.equal(sanitizePricingRule({ key: 'gemini-bad', input: 5, cacheRead: 10, output: 5 }), null);
  assert.equal(sanitizePricingRule({ key: 'gemini-2.5-flash-tts', input: 1, output: 5 }), null);

  const agg = aggregateModelsCost({
    'gemini-4-neon': { uncachedInput: 100_000, output: 10_000 },
    'mystery-local-model': { uncachedInput: 50_000, output: 5_000 },
  }, { date: '2026-12-26' });
  assert.equal(agg.pricedModels, 1);
  assert.equal(agg.unpricedModels, 1);
  assert.equal(agg.complete, false);
  assert.equal(formatUsd(agg.totalUsd), '$0.45');
  assert.equal(formatUsd(0.002), '<$0.01');
  assert.equal(formatUsd(null), '—');
});
