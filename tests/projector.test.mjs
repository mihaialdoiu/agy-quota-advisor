import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectTrajectoryPayload, extractUsageRecords } from '../src/collector/projector.mjs';
import { assertLoopbackAddress, discoverLocalDaemons, extractProjectName, sanitizeUserStatus } from '../src/collector/ls-client.mjs';
import { UsageLedger } from '../src/collector/ledger.mjs';

test('projector strips all prompts, replies, emails, and fake secrets', () => {
  const secretToken = 'AIzaSySUPER_SECRET_FAKE_KEY_999';
  const promptText = 'Please fix auth using password=hunter2 and email alice@example.com';
  const raw = {
    trajectory: {
      cascadeId: 'conv-1234',
      lastModifiedTime: '2026-12-26T18:00:00Z',
      steps: [
        { userMessage: { text: promptText }, apiKey: secretToken },
        { assistantMessage: { text: `Here is secret ${secretToken}` } },
      ],
      generatorMetadata: [
        {
          createdAt: '2026-12-26T18:00:01Z',
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon',
            prompt: promptText,
            response: secretToken,
            usage: {
              responseId: 'resp-1',
              inputTokens: 12000,
              cacheReadTokens: 8000,
              outputTokens: 1500,
              thinkingOutputTokens: 400,
              rawText: secretToken,
            },
          },
        },
        // Duplicate responseId must be deduplicated
        {
          chatModel: {
            modelDisplayName: 'Gemini 4 Neon',
            usage: {
              responseId: 'resp-1',
              inputTokens: 12000,
              cacheReadTokens: 8000,
              outputTokens: 1500,
            },
          },
        },
      ],
    },
  };

  const projected = projectTrajectoryPayload(raw);
  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes(secretToken), false);
  assert.equal(serialized.includes('hunter2'), false);
  assert.equal(serialized.includes('alice@example.com'), false);
  assert.equal(projected.entries.length, 1);

  const records = extractUsageRecords(projected);
  assert.equal(records.length, 1);
  assert.equal(records[0].uncachedInput, 12000);
  assert.equal(records[0].cacheRead, 8000);
  assert.equal(records[0].output, 1500);
  assert.equal(records[0].thinking, 400);
});

test('ls-client enforces loopback-only addresses and strips email PII', () => {
  assert.deepEqual(assertLoopbackAddress('127.0.0.1:5387'), { hostname: '127.0.0.1', port: 5387 });
  assert.deepEqual(assertLoopbackAddress('localhost:5387'), { hostname: '127.0.0.1', port: 5387 });
  assert.throws(() => assertLoopbackAddress('https://127.0.0.1:5387'), /HTTP/i);
  assert.throws(() => assertLoopbackAddress('evil.example:5387'), /non-loopback/i);

  const sanitized = sanitizeUserStatus(
    {
      userStatus: {
        email: 'private.user@example.com',
        name: 'Private User',
        planStatus: {
          availablePromptCredits: 420,
          planInfo: { planName: 'Pro', monthlyPromptCredits: 1000 },
        },
      },
    },
    {
      groups: [
        {
          displayName: 'Gemini',
          buckets: [{ bucketId: 'gemini-5h', remainingFraction: 0.65, resetTime: '2026-12-26T22:00:00Z' }],
        },
      ],
    },
  );
  const str = JSON.stringify(sanitized);
  assert.equal(str.includes('private.user@example.com'), false);
  assert.equal(str.includes('Private User'), false);
  assert.equal(sanitized.planName, 'Pro');
  assert.equal(sanitized.quotaGroups[0].remainingFraction, 0.65);
});

test('extractQuotaGroups excludes non-Gemini groups and normalizes multi-model Gemini label', () => {
  const sanitized = sanitizeUserStatus({
    userStatus: {
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini Neon (High)',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' },
            quotaInfo: { remainingFraction: 0.33, resetTime: '2026-12-26T21:00:00Z' },
          },
          {
            label: 'Gemini Hydrogen (Low)',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' },
            quotaInfo: { remainingFraction: 0.33, resetTime: '2026-12-26T21:00:00Z' },
          },
          {
            label: 'Claude Opus 5.5 (Low)',
            modelOrAlias: { model: 'MODEL_PLACEHOLDER_M400' },
            quotaInfo: { remainingFraction: 1, resetTime: '2026-12-27T00:00:00Z' },
          },
        ],
      },
    },
  });
  assert.equal(sanitized.quotaGroups.length, 1);
  assert.equal(sanitized.quotaGroups[0].label, 'Gemini');
  assert.deepEqual(sanitized.quotaGroups[0].models, ['MODEL_PLACEHOLDER_M532', 'MODEL_PLACEHOLDER_M525']);
});

test('discoverLocalDaemons returns only alive loopback daemon entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qa-daemon-'));
  try {
    await writeFile(join(dir, 'alive.json'), JSON.stringify({ pid: process.pid, httpPort: 54321, csrfToken: 'tok-live' }));
    await writeFile(join(dir, 'dead.json'), JSON.stringify({ pid: 999999999, httpPort: 54322, csrfToken: 'tok-dead' }));
    await writeFile(join(dir, 'bad.json'), '{not-json');
    const found = await discoverLocalDaemons({ daemonDir: dir });
    assert.equal(found.length, 1);
    assert.equal(found[0].hostname, '127.0.0.1');
    assert.equal(found[0].port, 54321);
    assert.equal(found[0].csrfToken, 'tok-live');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractProjectName strips full paths and UsageLedger aggregates byConversation/byProject', async () => {
  assert.equal(extractProjectName([{ workspaceFolderAbsoluteUri: 'file:///Users/alice/Projects/wave-mobile/' }]), 'wave-mobile');
  assert.equal(extractProjectName([]), 'Unassigned');

  const dir = await mkdtemp(join(tmpdir(), 'qa-ledger-'));
  try {
    const ledger = new UsageLedger({ dataDir: dir });
    await ledger.record(
      [
        { conversationId: 'conv-aaaa', turnKey: 't1', model: 'gemini-4-neon', uncachedInput: 1000, cacheRead: 2000, output: 500, timestamp: '2026-12-26T18:00:00Z' },
        { conversationId: 'conv-bbbb', turnKey: 't1', model: 'gemini-4-hydrogen', uncachedInput: 500, cacheRead: 0, output: 100, timestamp: '2026-12-26T18:05:00Z' },
      ],
      {
        'conv-aaaa': { id: 'conv-aaaa', shortId: 'conv-aaa', title: 'Audit plugin security', project: 'agy-context-dashboard', updatedAt: '2026-12-26T18:00:00Z' },
        'conv-bbbb': { id: 'conv-bbbb', shortId: 'conv-bbb', title: 'Fix navbar', project: 'wave-mobile', updatedAt: '2026-12-26T18:05:00Z' },
      },
    );
    const summary = ledger.summarize({ activeConversationId: 'conv-aaaa' });
    assert.equal(summary.activeConversation.title, 'Audit plugin security');
    assert.equal(summary.byConversation.length, 2);
    assert.equal(summary.byProject.length, 2);
    assert.ok(summary.allTime.byModel['gemini-4-neon']);

    // Reload from disk preserves conversation metadata
    const reloaded = new UsageLedger({ dataDir: dir });
    await reloaded.load();
    const s2 = reloaded.summarize({ activeConversationId: 'conv-aaaa' });
    assert.equal(s2.activeConversation.project, 'agy-context-dashboard');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('preserves original turn timestamps and interpolates multi-day fallback scans', async () => {
  const projected = projectTrajectoryPayload({
    trajectory: {
      cascadeId: 'multi-day',
      generatorMetadata: [
        { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { responseId: 'r1', inputTokens: 1000, outputTokens: 100 } } },
        { chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { responseId: 'r2', inputTokens: 2000, outputTokens: 200 } } },
      ],
    },
  });
  const records = extractUsageRecords(
    projected,
    'multi-day',
    '2026-12-27T12:00:00.000Z',
    '2026-12-26T18:00:00.000Z',
  );
  assert.equal(records.length, 2);
  assert.equal(records[0].hasExactTimestamp, false);
  assert.equal(records[0].timestamp, '2026-12-26T18:00:00.000Z');
  assert.equal(records[1].timestamp, '2026-12-27T12:00:00.000Z');

  const dir = await mkdtemp(join(tmpdir(), 'qa-ts-'));
  try {
    const ledger = new UsageLedger({ dataDir: dir });
    // Yesterday's turn recorded first
    await ledger.record([
      {
        conversationId: 'c1',
        turnKey: 'old-turn',
        model: 'gemini-4-neon',
        uncachedInput: 1000,
        cacheRead: 0,
        output: 100,
        timestamp: '2026-12-26T18:00:00.000Z',
        hasExactTimestamp: false,
      },
    ]);
    // Re-sync today: existing turn gets newer fallback timestamp, plus a brand-new turn today
    await ledger.record([
      {
        conversationId: 'c1',
        turnKey: 'old-turn',
        model: 'gemini-4-neon',
        uncachedInput: 1000,
        cacheRead: 0,
        output: 100,
        timestamp: '2026-12-27T12:00:00.000Z',
        hasExactTimestamp: false,
      },
      {
        conversationId: 'c1',
        turnKey: 'new-turn',
        model: 'gemini-4-neon',
        uncachedInput: 500,
        cacheRead: 0,
        output: 50,
        timestamp: '2026-12-27T12:00:00.000Z',
        hasExactTimestamp: false,
      },
    ]);

    const summary = ledger.summarize({
      activeConversationId: 'c1',
      now: Date.parse('2026-12-27T12:05:00.000Z'),
    });
    assert.equal(summary.today.totals.requests, 1);
    assert.equal(summary.today.totals.uncachedInput, 500);
    assert.equal(summary.last7Days.totals.requests, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extracts exact per-turn timestamps from steps metadata without leaking step text', async () => {
  const secret = 'SUPER_SECRET_STEP_PAYLOAD';
  const projected = projectTrajectoryPayload({
    trajectory: {
      cascadeId: 'exact-ts',
      steps: [
        { userMessage: { text: secret }, metadata: { createdAt: '2026-12-26T18:30:00.000Z' } },
        { assistantMessage: { text: secret }, metadata: { createdAt: '2026-12-27T11:55:00.000Z' } },
      ],
      generatorMetadata: [
        {
          stepIndices: [0],
          chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { responseId: 'r-old', inputTokens: 1000, outputTokens: 100 } },
        },
        {
          stepIndices: [1],
          chatModel: { modelDisplayName: 'Gemini 4 Neon', usage: { responseId: 'r-new', inputTokens: 500, outputTokens: 50 } },
        },
      ],
    },
  });

  const serialized = JSON.stringify(projected);
  assert.equal(serialized.includes(secret), false);

  const records = extractUsageRecords(projected, 'exact-ts', '2026-12-27T12:00:00.000Z', '2026-12-26T18:00:00.000Z');
  assert.equal(records[0].hasExactTimestamp, true);
  assert.equal(records[0].timestamp, '2026-12-26T18:30:00.000Z');
  assert.equal(records[1].hasExactTimestamp, true);
  assert.equal(records[1].timestamp, '2026-12-27T11:55:00.000Z');

  // Verify exact timestamp upgrades an older approximate timestamp in UsageLedger
  const dir = await mkdtemp(join(tmpdir(), 'qa-exact-'));
  try {
    const ledger = new UsageLedger({ dataDir: dir });
    await ledger.record([
      {
        conversationId: 'exact-ts',
        turnKey: 'r-old',
        model: 'Gemini 4 Neon',
        uncachedInput: 1000,
        cacheRead: 0,
        output: 100,
        timestamp: '2026-12-27T12:00:00.000Z',
        hasExactTimestamp: false,
      },
    ]);
    await ledger.record(records);
    const summary = ledger.summarize({
      activeConversationId: 'exact-ts',
      now: Date.parse('2026-12-27T12:05:00.000Z'),
    });
    assert.equal(summary.today.totals.requests, 1);
    assert.equal(summary.today.totals.uncachedInput, 500);
    assert.equal(summary.last7Days.totals.requests, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('extractQuotaGroups unwraps RetrieveUserQuotaSummary response wrapper with 5h and weekly windows', () => {
  const sanitized = sanitizeUserStatus(
    { userStatus: { planStatus: { planInfo: { planName: 'Pro' } } } },
    {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.58, resetTime: '2026-12-30T16:35:59Z' },
              { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.84, resetTime: '2026-12-27T15:03:17Z' },
            ],
          },
          {
            displayName: 'Claude and GPT models',
            buckets: [
              { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1 },
              { bucketId: '3p-5h', window: '5h', remainingFraction: 1 },
            ],
          },
        ],
      },
    },
  );
  assert.equal(sanitized.quotaGroups.length, 1);
  const g = sanitized.quotaGroups[0];
  assert.equal(g.label, 'Gemini Models');
  assert.equal(g.windows['5h'].remainingFraction, 0.84);
  assert.equal(g.windows['5h'].resetAt, '2026-12-27T15:03:17.000Z');
  assert.equal(g.windows.weekly.remainingFraction, 0.58);
  assert.equal(g.windows.weekly.resetAt, '2026-12-30T16:35:59.000Z');
});

test('extractAvailableGeminiModels deduplicates efforts, excludes Claude/GPT, and keeps future Gemini models', () => {
  const sanitized = sanitizeUserStatus({
    userStatus: {
      planStatus: { planInfo: { planName: 'Pro' } },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini Neon (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M532' } },
          { label: 'Gemini Neon (Medium)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M533' } },
          { label: 'Gemini Hydrogen (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M525' } },
          { label: 'Gemini 5 Lithium (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M999' } },
          { label: 'Claude Opus 5.5 (Low)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M400' } },
          { label: 'GPT-5.4 (High)', modelOrAlias: { model: 'gpt-5.4' } },
        ],
      },
    },
  });
  assert.deepEqual(sanitized.availableModels, [
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-5-lithium',
  ]);
});

test('extractQuotaGroups treats proto3 omitted remainingFraction with resetTime as exhausted (0)', () => {
  const sanitized = sanitizeUserStatus(
    { userStatus: { planStatus: { planInfo: { planName: 'Pro' } } } },
    {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2026-12-30T16:35:59Z' },
              { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: '2026-12-27T15:03:17Z' },
            ],
          },
        ],
      },
    },
  );
  const g = sanitized.quotaGroups[0];
  assert.equal(g.windows.weekly.remainingFraction, 0);
  assert.equal(g.windows['5h'].remainingFraction, 0.9);
});
