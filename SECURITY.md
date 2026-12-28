# Security Policy

## Security Model

`agy-quota-advisor` is designed as a minimal, zero-risk, read-only Antigravity MCP App plugin:

- **Zero runtime dependencies** — pure Node.js 22.15+ ESM built-ins only.
- **No host modification** — never patches `app.asar`, `app_storage.json`, or host binaries, and never enables `--remote-debugging-port` / Chrome DevTools Protocol.
- **No credential/keychain access** — never reads OS keychain entries, OAuth tokens, or `~/.gemini` credential files.
- **Loopback-only local RPC** — communicates strictly with `127.0.0.1` / `localhost` / `[::1]` using `ANTIGRAVITY_LS_ADDRESS` or alive local daemon metadata in `~/.gemini/antigravity/daemon/*.json`.
- **Single allowlisted outbound destination** — anonymous HTTPS `GET` only to `https://aistudio.google.com/docs/pricing` and `https://ai.google.dev/gemini-api/docs/pricing` (`credentials: 'omit'`, max 2 re-validated redirects, 10s timeout, 512 KiB cap, TLS verification enabled via `--use-system-ca`).
- **Strict data minimization** — never stores prompt text, response text, tool payloads, or emails. Ledger and pricing cache files are written atomically with `0o600` permissions.

## Reporting a Vulnerability

If you discover a security issue, please report it privately via **GitHub Security Advisories** (**Security** tab -> **Report a vulnerability**) on this repository rather than opening a public issue.
