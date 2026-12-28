# Changelog

All notable changes to this project will be documented in this file.

## [0.1.0] - 2026-12-28

### Added
- Standalone zero-dependency Node.js 22.15+ ESM Antigravity MCP App plugin (`ui://quota-advisor/app.html`).
- Live Google AI pricing sync from `https://aistudio.google.com/docs/pricing` and `https://ai.google.dev/gemini-api/docs/pricing` with strict HTTPS allowlisting, Markdown/HTML parsing, schema validation, atomic `0o600` caching, optional user overrides, and bundled fallback snapshot.
- Read-only loopback RPC collector supporting both env injection and `~/.gemini/antigravity/daemon/*.json` discovery with parallel bounded fetching and exact per-turn timestamps from `steps[i].metadata.createdAt`.
- Both **5-Hour Limit** and **Weekly Limit** quota headroom cards with countdowns and exact local reset dates/times, using the lowest remaining fraction across all windows for status and recommendations.
- Dynamic Gemini model discovery from `GetUserStatus` with Gemini-only catalog filtering and task-aware recommendations (`routine`, `coding`, `complex`).
- Per-conversation, per-project, and per-model cost breakdown tabs sorted most expensive first, with responsive auto-adjusting table layout and collapsible unit rates table.
- Local numeric ledger with multi-process merge-on-save, `5000`-record cap, and `archivedByDay` daily rollups.
- Per-record date pricing and single-request long-context tier calculation.
- Companion chat skill (`skills/quota-advisor/SKILL.md`).
