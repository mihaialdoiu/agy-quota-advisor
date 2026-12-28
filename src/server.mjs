#!/usr/bin/env node
// Zero-dependency stdio MCP server for Quota & Cost Advisor (agy-quota-advisor).
// Strictly read-only, loopback-only for Antigravity LS RPCs, and allowlisted
// anonymous HTTPS GET only for official Google AI pricing documentation.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { PricingCatalog } from './pricing/catalog.mjs';
import { AntigravityLsClient } from './collector/ls-client.mjs';
import { UsageLedger } from './collector/ledger.mjs';
import { buildAdvisorReport, VALID_TASK_TYPES } from './advisor/recommender.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const UI_HTML_PATH = join(ROOT, 'ui', 'app.html');

const SERVER_NAME = 'quota_advisor';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2025-06-18', '2025-11-25', '2026-01-26']);

const APP_URI = 'ui://quota-advisor/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      const value = arg.slice('--data-dir='.length).trim();
      if (value) return value;
    } else if (arg === '--data-dir' && argv[i + 1]) {
      const value = String(argv[i + 1]).trim();
      if (value) return value;
    }
  }
  return join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-quota-advisor');
}

const DATA_DIR = parseDataDir(process.argv.slice(2));
const pricingCatalog = new PricingCatalog({ dataDir: DATA_DIR });
const lsClient = new AntigravityLsClient();
const ledger = new UsageLedger({ dataDir: DATA_DIR });

const TOOLS = [
  {
    name: 'open_quota_dashboard',
    title: 'Quota & Cost',
    description:
      'Open the Quota & Cost Advisor side panel to inspect remaining quota headroom, token usage, estimated USD cost from official Google AI pricing docs, and model selection recommendations.',
    inputSchema: {
      type: 'object',
      properties: {
        task_type: {
          type: 'string',
          enum: VALID_TASK_TYPES,
          description: 'Task profile for model recommendation (routine, coding, or complex).',
        },
        refresh_pricing: {
          type: 'boolean',
          description: 'If true, force a refresh from official Google AI pricing docs.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Quota & Cost' },
          { type: 'global', title: 'Quota & Cost' },
        ],
      },
    },
  },
  {
    name: 'get_usage_and_quota',
    title: 'Get Usage & Quota',
    description:
      'Collect read-only numeric token usage, estimated USD costs, and remaining quota headroom across model groups.',
    inputSchema: {
      type: 'object',
      properties: {
        task_type: {
          type: 'string',
          enum: VALID_TASK_TYPES,
          description: 'Optional task profile for the accompanying recommendation.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'recommend_model',
    title: 'Recommend Model',
    description:
      'Recommend the best model to use right now based on remaining quota headroom, cost efficiency, and task complexity.',
    inputSchema: {
      type: 'object',
      properties: {
        task_type: {
          type: 'string',
          enum: VALID_TASK_TYPES,
          description: 'Task type: routine (fast/low cost), coding (balanced), or complex (highest capability).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sync_pricing',
    title: 'Sync Google AI Pricing',
    description:
      'Fetch and validate the latest Gemini pricing from official Google AI docs (aistudio.google.com/docs/pricing and ai.google.dev/gemini-api/docs/pricing) and update the local cache.',
    inputSchema: {
      type: 'object',
      properties: {
        force: {
          type: 'boolean',
          description: 'Force a refresh even if the cached catalog is still fresh (default true).',
        },
        task_type: {
          type: 'string',
          enum: VALID_TASK_TYPES,
          description: 'Optional task profile to preserve in the returned recommendation.',
        },
      },
      additionalProperties: false,
    },
  },
];

function formatTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function summarizeReportText(report) {
  const lines = [];
  const rec = report.recommendation?.primary;
  if (rec) {
    const quotaText = rec.remainingPercent !== null ? `${rec.remainingPercent}% left` : 'quota N/A';
    lines.push(`Recommended (${report.taskType}): ${rec.label} [${rec.tier}, $${rec.blendedPer1M.toFixed(2)}/1M blended, ${quotaText}]`);
    if (report.recommendation.rationale) lines.push(report.recommendation.rationale);
  }
  const s = report.usage.session;
  const d = report.usage.today;
  const w = report.usage.last7Days;
  lines.push(
    `Estimated Cost — Session: ${s.estimatedUsdFormatted} (${s.requests} reqs, ${formatTokens(s.uncachedInput + s.cacheRead)} in / ${formatTokens(s.output)} out) | Today: ${d.estimatedUsdFormatted} | 7d: ${w.estimatedUsdFormatted}${w.unpricedModels > 0 ? ` (excludes ${w.unpricedModels} unpriced/non-Gemini model${w.unpricedModels === 1 ? '' : 's'})` : ''}`,
  );
  const topConv = report.usage.byConversation?.[0];
  const topProj = report.usage.byProject?.[0];
  if (topConv || topProj) {
    const parts = [];
    if (topConv) parts.push(`Top conversation: ${topConv.title} (${topConv.estimatedUsdFormatted})`);
    if (topProj) parts.push(`Top project: ${topProj.project} (${topProj.estimatedUsdFormatted})`);
    lines.push(parts.join(' | '));
  }
  if (report.quotaGroups.length) {
    const q = report.quotaGroups
      .map(g => {
        const w5 = g.windows?.['5h'];
        const ww = g.windows?.weekly;
        if (w5 || ww) {
          const parts = [];
          if (w5) parts.push(`5h: ${w5.remainingPercent !== null ? `${w5.remainingPercent}%` : '—'}${w5.resetIn ? ` (resets ${w5.resetIn}${w5.resetAt ? `, ${w5.resetAt}` : ''})` : ''}`);
          if (ww) parts.push(`weekly: ${ww.remainingPercent !== null ? `${ww.remainingPercent}%` : '—'}${ww.resetIn ? ` (resets ${ww.resetIn}${ww.resetAt ? `, ${ww.resetAt}` : ''})` : ''}`);
          return `${g.label} [${parts.join(', ')}]`;
        }
        return `${g.label}: ${g.remainingPercent !== null ? `${g.remainingPercent}%` : '—'}${g.resetIn ? ` (resets ${g.resetIn}${g.resetAt ? `, ${g.resetAt}` : ''})` : ''}`;
      })
      .join(' | ');
    lines.push(`Quota — ${q}`);
  } else {
    lines.push('Quota — Live Antigravity LS unavailable (showing pricing & local ledger fallback).');
  }
  lines.push(`Pricing source: ${report.pricing.mode} (${report.pricing.liveModelCount} live Gemini models cached).`);
  return lines.join('\n');
}

async function collectReport({ taskType = 'coding', refreshPricing = false } = {}) {
  const normalizedTask = VALID_TASK_TYPES.includes(taskType) ? taskType : 'coding';
  await pricingCatalog.loadOverrides().catch(() => {});
  if (refreshPricing) {
    await pricingCatalog.sync({ force: true });
  } else if (!pricingCatalog.status().isFresh) {
    void pricingCatalog.sync({ force: false }).catch(() => {});
  }
  const [userStatus, usageSnapshot] = await Promise.all([
    lsClient.getUserStatus(),
    lsClient.getUsageSnapshot(),
  ]);
  if (usageSnapshot.available && usageSnapshot.records.length) {
    await ledger.record(usageSnapshot.records, usageSnapshot.conversations).catch(() => {});
  }
  const usageSummary = ledger.summarize({
    activeConversationId: usageSnapshot.activeConversationId,
  });
  return buildAdvisorReport({
    userStatus,
    usageSummary,
    liveRules: pricingCatalog.getLiveRules(),
    overrides: pricingCatalog.getOverrides(),
    pricingStatus: pricingCatalog.status(),
    taskType: normalizedTask,
  });
}

async function handleToolCall(name, rawArgs) {
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
  if (name === 'open_quota_dashboard') {
    const report = await collectReport({
      taskType: args.task_type || 'coding',
      refreshPricing: args.refresh_pricing === true,
    });
    return {
      content: [{ type: 'text', text: summarizeReportText(report) }],
      structuredContent: report,
    };
  }
  if (name === 'get_usage_and_quota') {
    const report = await collectReport({ taskType: args.task_type || 'coding' });
    return {
      content: [{ type: 'text', text: summarizeReportText(report) }],
      structuredContent: report,
    };
  }
  if (name === 'recommend_model') {
    const report = await collectReport({ taskType: args.task_type || 'coding' });
    const alt = report.recommendation.budgetAlternative;
    const text = [
      summarizeReportText(report),
      ...(alt ? [`Lower-cost alternative: ${alt.label} ($${alt.blendedPer1M.toFixed(2)}/1M blended, ${alt.tier}).`] : []),
    ].join('\n');
    return {
      content: [{ type: 'text', text }],
      structuredContent: report,
    };
  }
  if (name === 'sync_pricing') {
    const force = args.force !== false;
    const syncResult = await pricingCatalog.sync({ force });
    const report = await collectReport({ taskType: args.task_type || 'coding' });
    const statusText = syncResult.synced
      ? `Synced ${syncResult.loadedCount} Gemini models from ${syncResult.sourceUrl}.`
      : syncResult.skipped
        ? `Pricing sync skipped (${syncResult.skipped}); ${syncResult.loadedCount} live models active.`
        : `Pricing sync failed (${syncResult.error}); keeping ${syncResult.loadedCount > 0 ? 'cached live' : 'bundled fallback'} rates.`;
    return {
      content: [{ type: 'text', text: `${statusText}\n${summarizeReportText(report)}` }],
      structuredContent: { ...report, lastSync: syncResult },
    };
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (hasId) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments;
      const result = await handleToolCall(toolName, toolArgs);
      sendResult(id, result);
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: APP_URI,
            name: 'Quota & Cost Advisor UI',
            description: 'Interactive side-pane dashboard for quota headroom, live Google AI pricing, and model selection.',
            mimeType: APP_MIME,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== APP_URI) {
        sendError(id, -32002, `Resource not found: ${uri}`);
        return;
      }
      const html = await readFile(UI_HTML_PATH, 'utf8');
      sendResult(id, {
        contents: [
          {
            uri: APP_URI,
            mimeType: APP_MIME,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (hasId) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (hasId) {
      const code = Number.isInteger(err?.code) ? err.code : -32603;
      sendError(id, code, err?.message || 'Internal server error');
    }
  }
}

async function main() {
  await Promise.all([pricingCatalog.load(), ledger.load()]).catch(() => {});

  // Passive non-blocking refresh when cache is stale or absent.
  if (!pricingCatalog.status().isFresh) {
    const t = setTimeout(() => {
      void pricingCatalog.sync({ force: false }).catch(() => {});
    }, 500);
    t.unref?.();
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, 'Parse error');
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    void handleRequest(msg);
  });
  rl.on('close', () => {
    process.exit(0);
  });
}

void main();
