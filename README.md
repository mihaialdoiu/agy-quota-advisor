<div align="center">
  <img src="./assets/logo.svg" alt="agy-quota-advisor logo" width="64" height="64" />
  <h1>agy-quota-advisor</h1>
  <p>Zero-risk, read-only token usage, live Google AI pricing calculator, quota headroom tracker, and model selection advisor for Google Antigravity.</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.15-339933.svg" alt="Node >=22.15" />
    <img src="https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg" alt="Zero runtime dependencies" />
    <img src="https://img.shields.io/badge/mode-read--only%20%26%20allowlisted-informational.svg" alt="Read-only and allowlisted" />
  </p>
</div>

<p align="center">
  <img src="./assets/dashboard-preview.png" alt="agy-quota-advisor Dashboard" width="900" />
</p>

## Highlights

- **Live Google AI Pricing Sync** — Anonymously fetches and validates current Gemini token rates (input, cache read, output, `>200K` long-context tiers, and scheduled cutovers) from `aistudio.google.com/docs/pricing` and `ai.google.dev/gemini-api/docs/pricing`, with atomic `0o600` caching (24h TTL), optional `pricing-overrides.json`, and a bundled offline fallback snapshot.
- **5-Hour & Weekly Quota Headroom** — Shows both **5-Hour Limit** and **Weekly Limit** cards with remaining percentage, health bar, countdown, and exact local reset date/time. Status checks use the lowest remaining fraction across all windows so an exhausted weekly quota always triggers a warning.
- **Dynamic Model Recommendations** — Discovers the active Gemini models enabled in your Antigravity build from `GetUserStatus` (falling back to Neon, Carbon, Hydrogen, and Helium when offline) and recommends the best model plus a strictly cheaper alternative for `Routine`, `Coding`, or `Complex` tasks.
- **Per-Conversation, Per-Project & Per-Model Cost Breakdown** — Sorts usage by estimated USD cost descending with a responsive, auto-adjusting table layout and a collapsible **Model Rates & Headroom ($ / 1M tokens)** table.
- **Accurate Historical Cost Ledger** — Extracts exact per-turn UTC timestamps from `steps[i].metadata.createdAt`, prices every turn by its own date and single-request context tier, merges multi-process ledger writes safely, and rolls older records beyond `5000` into `archivedByDay` totals.
- **In-Antigravity MCP App + Chat Skill** — Renders directly in the side pane or left sidebar over stdio with zero open HTTP ports, plus a companion `quota-advisor` skill for chat queries.

## Security & Privacy

Built as a clean, non-invasive alternative to invasive UI-injection dashboards:

| Excluded (Zero-Risk Boundary) | Included (Safe Native Design) |
| :--- | :--- |
| No `--remote-debugging-port` / CDP injection | Native sandboxed MCP App (`ui://quota-advisor/app.html`) |
| No `app.asar` or `app_storage.json` patching | Standard `plugin.json` + stdio `mcp_config.json` |
| No OS keychain / OAuth token access | Read-only loopback RPC (`127.0.0.1` only) |
| No unsigned auto-updater | Manual git updates only |
| No prompt or response text storage | Numeric token/cost/quota ledger (`0o600` atomic writes) |
| No third-party runtime dependencies | Pure Node.js `>= 22.15` ESM built-ins only |

> **Note:** Estimated USD figures are API-equivalent reference estimates based on public Google AI rates, not official billing statements.

## Installation

### Prerequisites

- Node.js `>= 22.15` (required for built-in `--use-system-ca` TLS support)

### macOS / Linux

```sh
git clone https://github.com/mihaialdoiu/agy-quota-advisor.git
cd agy-quota-advisor
./install.sh
```

To remove the symlink later:

```sh
./install.sh --uninstall
```

After linking, open **Customizations / Plugins** in Antigravity and enable **Quota & Cost Advisor**.

## Verify It's Working

1. **Run the test suite:**
   ```sh
   npm test
   ```
   All unit, parser-fixture, privacy-projection, recommender, and stdio MCP smoke tests run via Node's built-in test runner.
2. **Open the dashboard:**
   Click **`+`** in Antigravity's side pane and select **Quota & Cost** (or open it from the left sidebar).
3. **Sync live pricing:**
   Click **Sync Pricing** in the top-right corner of the panel. The pricing pill updates to `Pricing: Live (<count> · just now)`.

## Configuration

- **`AGY_HIDE_TITLES=1`** — optional environment variable to replace conversation titles with anonymous `Session <shortId>` labels in the ledger and UI.
- **`pricing-overrides.json`** — optional file inside the plugin data directory (`~/.gemini/antigravity/plugin_data/agy-quota-advisor/pricing-overrides.json`) to override individual model rates (precedence: `override > live > fallback`).

## License

MIT License — see [LICENSE](./LICENSE).
