# Contributing

Thanks for contributing to `agy-quota-advisor`!

## Workflow

1. Fork or create a feature branch from `main`.
2. Make focused, minimal changes following the existing ESM style.
3. Run the full test suite before opening a pull request:
   ```sh
   npm test
   ```
4. Open a pull request targeting `main`.

## Hard Guidelines

- **Zero runtime dependencies:** Use Node.js 22.15+ built-in modules only.
- **Preserve the read-only boundary:** Do not add CDP injection, `app.asar` patching, OS keychain access, or unsigned auto-updaters.
- **Strict allowlist:** Outbound network calls must remain strictly allowlisted to official public Google AI pricing docs.
- **Data minimization:** Never log, store, or return prompt text, response text, emails, or auth tokens.
