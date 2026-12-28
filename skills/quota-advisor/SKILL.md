---
name: quota-advisor
description: 'Check remaining Antigravity quota, estimated token/USD costs from official Google AI pricing docs, and get model selection recommendations.'
---

# Quota & Cost Advisor (`quota-advisor`)

Use the `quota_advisor` MCP tools whenever the user asks about token usage, estimated cost, remaining quota, Google AI pricing sync, or which model to choose.

| User intent | Tool to call |
| --- | --- |
| Open the interactive Quota & Cost side panel | `open_quota_dashboard` |
| Check current session / today / 7-day token usage and remaining quota | `get_usage_and_quota` |
| Decide which model to use for a task (`routine`, `coding`, or `complex`) | `recommend_model` |
| Refresh Gemini rates from `aistudio.google.com/docs/pricing` / `ai.google.dev/gemini-api/docs/pricing` | `sync_pricing` |

## Rules

1. Always cite whether rates are `live` (synced from official Google AI docs), `override`, or `fallback` (bundled snapshot).
2. Remind the user that estimated USD costs are reference estimates based on public API rates, not official billing statements.
3. Never ask for or expose API keys, OAuth tokens, emails, or conversation contents.
