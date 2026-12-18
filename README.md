# Beszel AGY Proxy

Beszel lightweight reverse proxy (`127.0.0.1:8090 -> 127.0.0.1:8091`) that injects mobile-first **Antigravity** (multi-profile) and **Codex** quota tracking panels directly into the Beszel web UI.

## Architecture

- **[server.mjs](./server.mjs)**: HTTP/WebSocket proxy, PocketBase auth middleware, Antigravity & Codex API routes, and zero-PII `/_agy/health` endpoint.
- **Antigravity modules (`lib/`)**:
  - `agy-service.mjs` — Multi-profile polling scheduler, email-based snapshot mirroring, one-click primary credential promotion (`POST /_agy/profiles/promote`), `cache.json` (`0600`) persistence, and auto-weekly wakeup scheduler.
  - `profiles.mjs` — Multi-profile registry (`profiles.json`, `0600`) with strict ID/label/path validation and isolated `HOME` directories (`profiles/<id>`, `0700`).
  - `config.mjs` — Portable path defaults (`APP_ROOT`, `os.homedir()`), validated env config (`envInt`), isolated `agySpawnEnv()`, and atomic file writes.
  - `agy-cli.mjs` — Single-queue serialized `agy` subprocess runner (`enqueueCliTask`), settings cache, ephemeral warmup pings (`sendWarmupPing` with auto-cleanup), and error classification.
  - `oauth.mjs` — Profile-scoped headless SSH OAuth flow (`agy acp --login`) with active-submission lock checks.
  - `agents.mjs` — Per-profile conversation storage & `agy conversations compact` integration.
  - `history.mjs` — Account-isolated quota history (`history.jsonl`, `0600`), 24h/7d downsampling, and burn-rate ETA calculations.
  - `wakeup.mjs` — Shared wakeup record/cooldown helpers, unstarted 100%-full timer detection, lightest per-pool model selection, and Antigravity weekly wakeup state (`wakeup-state.json`, `0600`).
- **Codex modules (`lib/`)**: `codex-usage.mjs` (Sub2API quota, manual & weekly double-full wakeup via `/admin/accounts/:id/test`, SSE-safe with zero reply retention, `codex-wakeup-state.json` `0600`), `codex-quota-history.mjs`.
- **Frontend (`public/`)**: Vanilla ES modules (`widget.js`, `views.js`, `models.js`, `codex.js`, `api.js`) + `styles.css`, served with `Cache-Control: no-store`.
- **Environment template**: See [`.env.example`](./.env.example) for optional runtime overrides.

## Development & Verification

Requires Node.js >= 22 (zero external npm dependencies):

```bash
npm run check   # Syntax checks, frontend/CSS hygiene, and /_agy/health zero-PII check
npm test        # Runs test/*.test.mjs in isolated temp directories
npm run verify  # Runs both check and test
```

## Runtime Files & Permissions

All sensitive state files (`profiles.json`, `cache.json`, `history.jsonl`, `wakeup-state.json`, `codex-wakeup-state.json`, `codex-quota-history.jsonl`, `codex-quota-resets.json`) are enforced at `0600`, and isolated profile directories under `profiles/` are enforced at `0700`.

Service management:

```bash
systemctl --user restart beszel-agy-proxy.service
systemctl --user status beszel-agy-proxy.service
curl -s http://127.0.0.1:8090/_agy/health
```
