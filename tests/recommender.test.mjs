import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAdvisorReport, classifyQuotaStatus } from '../src/advisor/recommender.mjs';

test('classifies quota thresholds accurately', () => {
  assert.equal(classifyQuotaStatus(0.5), 'healthy');
  assert.equal(classifyQuotaStatus(0.24), 'conserve');
  assert.equal(classifyQuotaStatus(0.05), 'low');
  assert.equal(classifyQuotaStatus(0), 'exhausted');
  assert.equal(classifyQuotaStatus(null), 'unknown');
});

test('matches MODEL_PLACEHOLDER aliases, excludes non-Gemini, and steers away from exhausted groups', () => {
  const now = Date.parse('2026-12-26T18:00:00Z');
  const report = buildAdvisorReport({
    userStatus: {
      available: true,
      planName: 'Pro',
      quotaGroups: [
        { id: 'quota-1', label: 'Gemini', models: ['MODEL_PLACEHOLDER_M532', 'MODEL_PLACEHOLDER_M525'], remainingFraction: 0.80, resetAt: '2026-12-26T21:00:00Z' },
        { id: 'quota-2', label: 'Gemini (Argon)', models: ['MODEL_PLACEHOLDER_M417'], remainingFraction: 0, resetAt: '2026-12-26T22:00:00Z' },
      ],
    },
    usageSummary: {
      activeConversationId: 'c1',
      recordCount: 2,
      session: { totals: { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000, thinking: 0, cacheHitRate: 0.667 }, byModel: { 'gemini-4-neon': { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, output: 10_000 } } },
      today: { totals: { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000, thinking: 0, cacheHitRate: 0.667 }, byModel: { 'gemini-4-neon': { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, output: 10_000 } } },
      last7Days: { totals: { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, cacheWrite: 0, output: 10_000, thinking: 0, cacheHitRate: 0.667 }, byModel: { 'gemini-4-neon': { requests: 2, uncachedInput: 50_000, cacheRead: 100_000, output: 10_000 } } },
    },
    taskType: 'complex',
    now,
  });

  // Only active Antigravity Gemini models appear
  assert.equal(report.models.every(m => m.key.startsWith('gemini-')), true);
  assert.deepEqual(
    new Set(report.models.map(m => m.key)),
    new Set(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium']),
  );

  // MODEL_PLACEHOLDER_M532 maps to gemini-4-neon (80% left)
  const neon = report.models.find(m => m.key === 'gemini-4-neon');
  assert.equal(neon.remainingPercent, 80);

  // MODEL_PLACEHOLDER_M525 maps to gemini-4-hydrogen (80% left)
  const hydrogen = report.models.find(m => m.key === 'gemini-4-hydrogen');
  assert.equal(hydrogen.remainingPercent, 80);

  // Non-active Argon group still surfaces in lowQuotaWarnings when exhausted
  assert.equal(report.lowQuotaWarnings.some(w => w.group === 'Gemini (Argon)' && w.status === 'exhausted'), true);
  assert.equal(report.usage.session.estimatedUsdFormatted, '$0.32');

  const routineReport = buildAdvisorReport({
    userStatus: { available: false, quotaGroups: [] },
    taskType: 'routine',
    now,
  });
  assert.equal(routineReport.lsAvailable, false);
  assert.equal(routineReport.recommendation.primary.tier, 'fast');
});

test('sorts byConversation, byProject, and byModel by estimated USD descending', () => {
  const report = buildAdvisorReport({
    usageSummary: {
      activeConversationId: 'c-cheap',
      activeConversation: { id: 'c-cheap', shortId: 'c-cheap', title: 'Quick tweak', project: 'alpha' },
      recordCount: 3,
      session: { totals: { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 }, byModel: { 'gemini-4-hydrogen': { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 } } },
      today: { totals: { requests: 3, uncachedInput: 110_000, cacheRead: 0, output: 21_000 }, byModel: {} },
      last7Days: { totals: { requests: 3, uncachedInput: 110_000, cacheRead: 0, output: 21_000 }, byModel: {} },
      allTime: {
        byModel: {
          'gemini-4-hydrogen': { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 },
          'gemini-4-neon': { requests: 2, uncachedInput: 100_000, cacheRead: 0, output: 20_000 },
        },
      },
      byConversation: [
        { conversationId: 'c-cheap', shortId: 'c-cheap', title: 'Quick tweak', project: 'alpha', totals: { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 }, byModel: { 'gemini-4-hydrogen': { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 } } },
        { conversationId: 'c-exp', shortId: 'c-exp', title: 'Deep refactor', project: 'beta', totals: { requests: 2, uncachedInput: 100_000, cacheRead: 0, output: 20_000 }, byModel: { 'gemini-4-neon': { requests: 2, uncachedInput: 100_000, cacheRead: 0, output: 20_000 } } },
      ],
      byProject: [
        { project: 'alpha', conversationCount: 1, totals: { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 }, byModel: { 'gemini-4-hydrogen': { requests: 1, uncachedInput: 10_000, cacheRead: 0, output: 1_000 } } },
        { project: 'beta', conversationCount: 1, totals: { requests: 2, uncachedInput: 100_000, cacheRead: 0, output: 20_000 }, byModel: { 'gemini-4-neon': { requests: 2, uncachedInput: 100_000, cacheRead: 0, output: 20_000 } } },
      ],
    },
  });

  assert.equal(report.usage.byConversation[0].conversationId, 'c-exp');
  assert.equal(report.usage.byProject[0].project, 'beta');
  assert.equal(report.usage.byModel[0].model, 'gemini-4-neon');
  assert.ok(report.usage.byConversation[0].estimatedUsd > report.usage.byConversation[1].estimatedUsd);
});

test('recommendations are restricted to Antigravity-available models (Neon, Carbon, Hydrogen, Helium)', () => {
  const allowed = new Set(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium']);
  for (const taskType of ['routine', 'coding', 'complex']) {
    const report = buildAdvisorReport({ taskType });
    assert.ok(report.recommendation.primary, `Expected primary for ${taskType}`);
    assert.equal(
      allowed.has(report.recommendation.primary.key),
      true,
      `Primary ${report.recommendation.primary.key} is not in Antigravity-available set for ${taskType}`,
    );
    if (report.recommendation.budgetAlternative) {
      assert.equal(
        allowed.has(report.recommendation.budgetAlternative.key),
        true,
        `Alternative ${report.recommendation.budgetAlternative.key} is not in Antigravity-available set for ${taskType}`,
      );
    }
    assert.equal(report.availableModelsSource, 'fallback');
  }
});

test('uses live userStatus.availableModels dynamically when provided', () => {
  const report = buildAdvisorReport({
    userStatus: {
      available: true,
      availableModels: ['gemini-5-lithium'],
      quotaGroups: [],
    },
    liveRules: [
      {
        key: 'gemini-5-lithium',
        matchKeys: ['gemini-5-lithium'],
        input: 0.5,
        cacheRead: 0.05,
        cacheWrite: 0,
        output: 2.0,
      },
    ],
    taskType: 'coding',
  });
  assert.equal(report.availableModelsSource, 'live');
  assert.deepEqual(report.availableModels, ['gemini-5-lithium']);
  assert.equal(report.recommendation.primary.key, 'gemini-5-lithium');
  assert.equal(report.recommendation.primary.rateSource, 'live');
});

test('uses lowest remaining fraction across all windows (weekly=0 + 5h=0.9 is exhausted)', () => {
  const report = buildAdvisorReport({
    userStatus: {
      available: true,
      availableModels: ['gemini-4-neon', 'gemini-4-hydrogen'],
      quotaGroups: [
        {
          id: 'gemini-5h',
          label: 'Gemini Models',
          remainingFraction: 0.9,
          windows: {
            '5h': { remainingFraction: 0.9, resetAt: '2026-12-27T18:00:00Z' },
            weekly: { remainingFraction: 0, resetAt: '2026-12-30T16:00:00Z' },
          },
        },
      ],
    },
    taskType: 'coding',
  });
  for (const m of report.models) {
    assert.equal(m.remainingPercent, 0);
    assert.equal(m.status, 'exhausted');
  }
});

test('budgetAlternative is always strictly cheaper than primary or null', () => {
  for (const taskType of ['routine', 'coding', 'complex']) {
    const report = buildAdvisorReport({ taskType });
    if (report.recommendation.budgetAlternative) {
      assert.ok(
        report.recommendation.budgetAlternative.blendedPer1M < report.recommendation.primary.blendedPer1M,
        `budgetAlternative must be strictly cheaper than primary for ${taskType}`,
      );
    }
  }
});

test('prices historical records by record date, not today', () => {
  const report = buildAdvisorReport({
    usageSummary: {
      activeConversationId: 'c1',
      recordCount: 1,
      session: {
        totals: { requests: 1, uncachedInput: 1_000_000, cacheRead: 0, output: 0 },
        byModel: { 'gemini-3.8-flash': { requests: 1, uncachedInput: 1_000_000, cacheRead: 0, output: 0 } },
        records: [
          {
            conversationId: 'c1',
            turnKey: 't1',
            model: 'gemini-3.8-flash',
            uncachedInput: 1_000_000,
            cacheRead: 0,
            cacheWrite: 0,
            output: 0,
            thinking: 0,
            timestamp: '2026-12-26T18:00:00Z',
          },
        ],
      },
      today: { totals: { requests: 0, uncachedInput: 0, cacheRead: 0, output: 0 }, byModel: {}, records: [] },
      last7Days: { totals: { requests: 1, uncachedInput: 1_000_000, cacheRead: 0, output: 0 }, byModel: {}, records: [] },
    },
    // After the 2027-01-01 price doubling ($0.75 -> $1.50)
    now: Date.parse('2027-01-05T12:00:00Z'),
  });
  assert.equal(report.usage.session.estimatedUsd, 0.75);
});
