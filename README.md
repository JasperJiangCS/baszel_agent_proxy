# Beszel AGY Proxy

Beszel lightweight reverse proxy (`127.0.0.1:8090 -> 127.0.0.1:8091`) that injects mobile-first **Antigravity** (multi-profile, admin-only) and **Sub2API** (multi-platform gateway: OpenAI & Antigravity) quota panels directly into the Beszel web UI. Zero external npm dependencies (Node.js >= 22 + vanilla ES modules).

## Architecture

- **[server.mjs](./server.mjs)**: Thin HTTP/WebSocket proxy, PocketBase auth middleware, route tables (`/_agy/sub2api/*` with `/_agy/codex/*` compatibility aliases), `X-Agy-Version` asset header, local 404/sanitized 500 error boundary, zero-PII `/_agy/health`, and RAII shutdown (`closeAllConnections`).
- **Core primitives (`lib/core/`)**:
  - `quota-state.mjs` — Single Source of Truth (SSOT) for `computeTimerState` (`pending | active | expired | unknown`, combining consumption, locked samples, and wakeup anchors) and `computeEffectiveAccountStatus` (reconciling stale gateway `rateLimitUntil` flags against live quota).
  - `wakeup-scheduler.mjs` — Reusable jittered weekly double-full wakeup scheduler with RAII `dispose()`.
  - `wakeup-store.mjs` — Shared wakeup record/cooldown helpers and `0600`-enforced JSON state persistence (per-pool Sub2API + pooled AGY).
  - `jsonl-store.mjs` — Shared `0600`-enforced JSONL retention & compaction store used by both AGY and Sub2API quota histories.
  - `asset-version.mjs` — Recursive `public/**` asset discovery and deterministic short hash manifest (`X-Agy-Version`).
- **Local Antigravity (`lib/agy/`)**:
  - `service.mjs` — Multi-profile polling, email-based dedup mirroring, settings, async profile deletion isolation, and weekly wakeup coordination.
  - `promote.mjs` — Transactional primary credential promotion (`POST /_agy/profiles/promote`) with automatic primary backup, identical-token short-circuit, cached fast-path handoff, and full credential/snapshot rollback on error.
  - `snapshot-store.mjs` — Allowlisted snapshot hydration, cache persistence (`cache.json`, `0600`), dedup mirroring, backup creation, and fast promotion mirroring.
  - `profiles.mjs` — Multi-profile registry (`profiles.json`, `0600`, default `MAX_PROFILES=20`) with isolated `HOME` directories (`profiles/<id>`, `0700`).
  - `agy-cli.mjs` — Single-concurrency priority queue, process-group timeout & shutdown killer (`killProcessGroup`), per-profile task cancellation & scoped temp-log cleanup, and ephemeral warmup pings (always cleans temp conversation DBs even during shutdown).
  - `parsers.mjs`, `credentials.mjs` — Pure CLI output/error parsers and atomic OAuth credential/settings I/O.
  - `oauth.mjs`, `agents.mjs`, `history.mjs`, `wakeup-helpers.mjs` — Scoped headless SSH OAuth (`agy acp --login`), live process & conversation storage/compaction, account-isolated history (`history.jsonl`, `0600`), and bucket/model helpers.
- **Sub2API Gateway (`lib/sub2api/`)**:
  - `service.mjs` — Injectable factory `createSub2ApiService()` with RAII `dispose()`, batch `today-stats/batch` polling, SSOT `timerState`/`effectiveStatus`, per-pool multi-pool wakeup scheduling & annotation, external-email wakeup suppression, and zero-reply-leak SSE wakeup tests.
  - `gateway-reader.mjs` — Read-side Sub2API admin adapter with bounded pagination (`MAX_ACCOUNT_PAGES=20`).
  - `adapters/` — Extensible platform adapter registry (`openai.mjs`, `antigravity.mjs`, `index.mjs`) with pool-scoped wakeup model selection. The Antigravity adapter extracts `antigravity_quota_groups`, `subscription_tier`, and `ai_credits` while immediately discarding the large `antigravity_quota_details` blob.
  - `cache-pool.mjs`, `client.mjs`, `quota-history.mjs`, `reset-store.mjs` — Generation-based async cache invalidation with error-retry throttling, HTTP/SSE client, multi-platform quota history (`codex-quota-history.jsonl`, `0600`), and lost-response-safe reset store (`codex-quota-resets.json`, `0600`).
- **Shared config & proxy (`lib/`)**: `config.mjs` (portable defaults, `envInt`, isolated `agySpawnEnv`, atomic writes), `proxy.mjs` (HTML asset injection with `?v=<assetVersion>`, abort/size-safe `readJsonBody`, PocketBase auth verification, SSE/WS upgrade proxy).
- **Frontend (`public/`)**:
  - `widget.js` — Thin bootstrap, admin-gated `#antigravity` & public `#sub2api` (legacy `#codex`) hash router, timers, and `X-Agy-Version` mismatch reload banner.
  - `api.js`, `models.js`, `ui/shared.js` — Auth/role/version/timeout-aware fetch helper, SSOT `timerState` formatting, model metadata, icons, scroll & focus-preserving renderer, and error rendering.
  - `agy/` — `controller.js` (abort-safe reads + shared `runMutation`), `modal-controller.js`, `view.js`, `sections.js`, `modal.js`.
  - `sub2api/` — `store.js`, `controller.js`, `view.js`, `sections.js` (dynamic group filter across `All` / `OpenAI` / `Antigravity` / future groups, per-pool wakeup actions, 14-day history & model rankings).

## Development & Verification

```bash
npm run check   # Recursive syntax checks, frontend/CSS hygiene, path check, and zero-PII health check
npm test        # Runs test/*.test.mjs in isolated temp directories
npm run verify  # Runs both check and test
```

## Runtime Files & Permissions

All sensitive state files (`profiles.json`, `cache.json`, `history.jsonl`, `wakeup-state.json`, `codex-wakeup-state.json`, `codex-quota-history.jsonl`, `codex-quota-resets.json`) are enforced at `0600`, and isolated directories (`profiles/`, `.runtime/`) are enforced at `0700`.

Service management:

```bash
systemctl --user restart beszel-agy-proxy.service
systemctl --user status beszel-agy-proxy.service
curl -s http://127.0.0.1:8090/_agy/health
```
