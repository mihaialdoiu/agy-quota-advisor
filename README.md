<div align="center">
  <img src="./assets/logo.svg" alt="agy-quota-advisor logo" width="64" height="64" />
  <h1>agy-quota-advisor</h1>
  <p>Read-only token usage, live Google AI pricing, quota headroom, and model recommendations for Google Antigravity.</p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/node-%3E%3D22.15-339933.svg" alt="Node >=22.15" />
    <img src="https://img.shields.io/badge/runtime%20deps-0-brightgreen.svg" alt="Zero runtime dependencies" />
    <img src="https://img.shields.io/badge/mode-read--only-informational.svg" alt="Read-only" />
  </p>
</div>

<p align="center">
  <img src="./assets/dashboard-preview.png" alt="agy-quota-advisor Dashboard" width="900" />
</p>

## Highlights

- **5-Hour & Weekly Quota Headroom** — Track remaining quota percentages, countdowns, and exact local reset dates/times across both windows.
- **Live Google AI Pricing** — Automatically pulls current Gemini token rates (including cache discounts and long-context tiers) from Google's public pricing pages, with an offline fallback.
- **Smart Model Recommendations** — Discovers the Gemini models currently available in your Antigravity build and suggests the best fit (plus a cheaper alternative) for `Routine`, `Coding`, or `Complex` tasks.
- **Cost Breakdown** — See estimated token usage and cost sorted by **Conversation**, **Project**, or **Model**, with a collapsible unit-rates table.
- **Native Side Panel + Chat Skill** — Opens directly in Antigravity's side pane or sidebar, and answers quota/cost questions in chat.

## Security & Privacy

- **Zero telemetry or data exfiltration** — Your usage stats, conversations, and project names never leave your machine.
- **One outbound call only** — An anonymous HTTPS `GET` to Google's public pricing docs (`aistudio.google.com/docs/pricing` and `ai.google.dev/gemini-api/docs/pricing`). No credentials, cookies, or user data are sent.
- **No prompts or credentials stored** — Only numeric token counts, timestamps, model names, and quota percentages are saved locally.
- **Non-invasive & dependency-free** — Read-only MCP App built with pure Node.js built-ins. It never patches Antigravity, opens debug ports, or touches your OS keychain.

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

To uninstall:

```sh
./install.sh --uninstall
```

### Windows (PowerShell)

```powershell
git clone https://github.com/mihaialdoiu/agy-quota-advisor.git
cd agy-quota-advisor
.\install.ps1
```

`install.ps1` creates a directory junction (no Administrator privileges required). To uninstall:

```powershell
.\install.ps1 -Uninstall
```

After installing, open **Customizations / Plugins** in Antigravity and enable **Quota & Cost Advisor**.

## Ask in Chat

The bundled `quota-advisor` skill lets you check quota, cost, and model recommendations directly in chat:

- *"Open the Quota & Cost Advisor panel"* — opens the interactive side panel.
- *"How much quota do I have left?"* — reports your 5-hour and weekly limits, reset times, and current usage/cost.
- *"Which model should I use for this coding task?"* — recommends the best active Gemini model (plus a cheaper alternative) for `routine`, `coding`, or `complex` work.
- *"Sync the latest Google AI pricing"* — refreshes Gemini token rates from Google's public pricing docs.

## Verify It's Working

1. **Run the tests:**
   ```sh
   npm test
   ```
2. **Open the dashboard:**
   Click **`+`** in Antigravity's side pane and select **Quota & Cost** (or open it from the left sidebar).
3. **Sync live pricing:**
   Click **Sync Pricing** in the top-right corner of the panel.

## Configuration

- **`AGY_HIDE_TITLES=1`** — Optional env var to display anonymous `Session <id>` labels instead of conversation titles.
- **`pricing-overrides.json`** — Optional file in `~/.gemini/antigravity/plugin_data/agy-quota-advisor/` (or `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-quota-advisor\` on Windows) to override individual model rates.

## License

MIT License — see [LICENSE](./LICENSE).
