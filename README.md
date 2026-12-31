# Beszel AGY Proxy

Beszel lightweight reverse proxy (`127.0.0.1:8090 -> 127.0.0.1:8091`) that injects mobile-first **Antigravity** (multi-profile, admin-only), **Sub2API** (multi-platform gateway: OpenAI & Antigravity) and optional **Gemini App2API** (admin-only) quota panels directly into the Beszel web UI. Zero external npm dependencies (Node.js >= 22 + vanilla ES modules).

## Architecture

- **[server.mjs](./server.mjs)**: Thin HTTP/WebSocket proxy, PocketBase auth middleware, route tables (`/_agy/sub2api/*` with `/_agy/codex/*` compatibility aliases), `X-Agy-Version` asset header, local 404/sanitized 500 error boundary, zero-PII `/_agy/health`, and RAII shutdown (`closeAllConnections`).
- **Core primitives (`lib/core/`)**:
  - `cache-cell.mjs` — Generation-guarded, single-flight snapshots with error backoff for both gateways.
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
- **Gemini App2API (`lib/gemini/`)**: `routes.mjs` registers only admin routes. `client.mjs` manages a private upstream session, login renewal, CSRF, bounded JSON and shutdown. `snapshot.mjs` projects account and gateway data onto explicit field lists. `service.mjs` coalesces quota jobs and isolates model tests from reads.
- **Shared config & proxy (`lib/`)**: `config.mjs` (portable defaults, `envInt`, isolated `agySpawnEnv`, atomic writes), `proxy.mjs` (HTML asset injection with `?v=<assetVersion>`, abort/size-safe `readJsonBody`, PocketBase auth verification, SSE/WS upgrade proxy).
- **Frontend (`public/`)**:
  - `widget.js` — Thin bootstrap, admin-gated `#antigravity` / `#gemini` and authenticated `#sub2api` (legacy `#codex`) hash router, timers, and `X-Agy-Version` mismatch reload banner.
  - `api.js`, `models.js`, `ui/shared.js` — Auth/role/version/timeout-aware fetch helper, SSOT `timerState` formatting, model metadata, icons and error rendering.
  - `ui/panel.js` + `ui/panel.css` — One card contract (`usagePanel`), provider/action registry, account rail, quota pools, accessible meters, refresh/detail controls, summary strip and one optional HTTPS console link on detail. `ui/metrics.js` owns KPI formatting. Views only adapt domain fields and supply provider-specific sections. The meter distinguishes remaining vs used vs raw percentages and never reports missing as zero.
  - `ui/controls.js`, `ui/controls.css` — Shared segmented selectors, setting switches, disclosure buttons/bodies and a local detail picker generated from the rendered headings. Use stable per-instance keys: e.g. `variants:${item.id}` instead of a global model key. The static check rejects hand-written control markup in adapters.
  - `ui/renderer.js`, `ui/control-motion.js` — Retain controls through acknowledgements, restore input selection/scroll, and animate only changed states. Closed content is inert while exiting and removed afterwards. Control state belongs to each domain controller, never to the animation.
  - `ui/interactions.js` + `ui/motion.js` + `ui/selection.js` — Touch and keyboard navigation, independent horizontal positions, reduced-motion handling and storage of opaque account IDs. Unchanged top-level cards keep their DOM when another card refreshes.
  - `agy/` — `controller.js` (abort-safe reads + shared `runMutation`), `modal-controller.js`, `view.js`, `sections.js`, `modal.js`.
  - `sub2api/` — `store.js`, `controller.js`, `view.js`, `sections.js` (dynamic group filter across `All` / `OpenAI` / `Antigravity` / future groups, per-pool wakeup actions, 14-day history & model rankings).
  - `gemini/` — `controller.js` (session lifetime, visibility-aware updates, confirmation), `view.js` (account comparison & detail), `sections.js` (models and gateway), `styles.css` (only the test confirmation and recent request strip).

## Mobile usage panels

- **目录** in a detail page uses the OS picker to move to a section without changing the route. The AGY model list starts on **可用**. The model list, each model explanation, saved conversations, Sub2API configuration and Gemini verification can be expanded independently.
- Drag or tap the chart window, date range, model availability filter, gateway group and metric selectors. Wide groups scroll natively. Settings that write data (default model, weekly activation pool) and OAuth actions require an explicit activation. Arrow keys on a write control only move focus.
- Switches show the requested position and a pending indicator while saving; accessibility state remains the last server-confirmed value. Duplicate submissions are blocked. A failed write returns to the previous position; a lost response still requires a subsequent status check. No model tests are issued by any animation.
- Scroll the account rail, tap an account, or swipe left/right across a quota area. The gesture ignores buttons, links, multi-touch, screen edges and vertical movement. It stops at the first and last accounts. Keyboard: Left/Right, Home/End on a focused account. Swiping selects an account through the same controller as tapping; it never triggers a wakeup or model test.
- Tap **详情** or the bottom summary for detail. Sub2API and Gemini each have a single **控制台** link at the top of their admin detail. Account changes, page transitions and meter changes respect the system's reduced-motion setting.
- In the admin overview and detail, the small version beside each gateway name identifies the running release, not the proxy asset hash or latest available update. `public/ui/gateway-version.js` loads it independently from quota, once per gateway rather than per account. Missing versions are omitted. `lib/core/gateway-version.mjs` accepts only short release identifiers and caches them for five minutes across tabs. Both version endpoints require admin access. `GET /_agy/sub2api/version` reads `/settings/public` without the management key.
- Text, meter width, accessibility and threshold colors share one rounded reading. Update the mounted meter for the same account and window: CSS interpolates from its current width (480 ms) and color (300 ms). Never start an animation on `template.content`: its document has no active timeline. Unknown readings have no fill, and switching accounts does not interpolate between balances.
- Follow Beszel's mobile system-card styling: inherited chart variables, muted header, 10px resource meters with green/yellow/red fills and separate high-contrast text. Use the provider accents for identity and controls, never as quota status. Compact widths below 390px move the meter to its own row.
- Test iPhone 15 Pro Max at 430 × 932 CSS px (also 430 × 739 with browser controls; 3× pixel ratio). Drag the meter, release under 48px to spring back, or drag beyond the threshold for a new account. The outer 24px are reserved for OS navigation. Only the first visible reading animates in; subsequent polls preserve the account viewport. Reduced motion disables transform effects, not selection.
- Smoke test at 320, 390 and 430 CSS px in both themes. Verify returning from details keeps the active account, scrolling a different card does not change selection, and a non-admin sees only authorized content. Automated component/gesture coverage: `node --test test/usage-panels.test.mjs test/mobile-controls.test.mjs`.

## Gemini App2API setup

Keep the console and model transport private. The **server** accepts an explicit `http://127.0.0.1:PORT` SSH forward or an exact `https://machine.tailnet.ts.net[:PORT]` origin (no trailing slash). Prefer the Tailscale HTTPS admin relay when it compresses large overview responses. Verify the endpoint belongs to this gateway before provisioning credentials; never configure an untrusted origin. The optional **browser** link must point to a separate HTTPS console accessible from the phone (e.g. Tailscale Serve); it does not pass credentials or bypass console login. The proxy never reads Pi keys. Without `GEMINI_APP2API_URL` the card stays hidden.

Authentication: the deployed gateway's caller key can obtain tier-level quota aggregates via the `gemini_quota` MCP tool, not individual `/admin/api/accounts` data. The proxy owns a separate in-memory admin cookie and CSRF token. An explicit `401 ADMIN_LOGIN_REQUIRED` renews that session and retries once. Timeouts or ambiguous writes are not replayed. Browser console login and the Beszel session are independent.

Store the console password in a `0600` file outside this repo, inside a `0700` directory. Configure a systemd user drop-in for `beszel-agy-proxy.service`:

```ini
[Service]
LoadCredential=gemini-app2api.password:%h/.config/beszel/gemini-app2api.password
Environment=GEMINI_APP2API_URL=https://machine.tailnet.ts.net:11443
Environment=GEMINI_APP2API_ADMIN_URL=https://machine.tailnet.ts.net:11443/admin/
```

Replace the example address. Run `systemctl --user daemon-reload` and restart the proxy. Restart it after password rotation too. Open Beszel as admin, then use `/#gemini`. To disable, remove just this drop-in, reload systemd and restart. No new listening port, persistent account cache, or model polling is needed.

- `GET /_agy/gemini/usage`: reads one `/accounts` snapshot (45 s cache). Google usage and weekly windows are **used**, not remaining, only when explicitly identified by the provider. An elapsed window is not proof of a refill. Gateway calls/attempts and per-model counters are not daily counts.
- `POST /_agy/gemini/refresh`: `{ "accountId": "acc_…" }` queries one account, `{ "trigger": "manual" }` requests a native bulk job. A visible, logged-in view checks about once per minute and uses `trigger: auto` only for old/missing readings (5 min gate). No model calls. A failed read keeps the previous snapshot and shows a warning.
- `GET /_agy/gemini/version`: overview reads only the release from `/admin/api/diagnostics`; no diagnostic data is forwarded. A newer detail snapshot also updates the version cache, so returning to the overview needs no additional read.
- `GET /_agy/gemini/gateway`: detail only, separate 55 s cache. Only the running version, summary statistics and up to 24 recent anonymous outcomes are retained. Raw traces, session IDs, settings, and audit entries are discarded.
- `POST /_agy/gemini/test`: requires a known, eligible account/model and explicit `confirmed: true`. This **consumes quota**. No arbitrary prompt, automatic test, response text, or raw upstream errors. Concurrent tests are rejected, with a 30 s cooldown.

## Development & Verification

```bash
npm run check   # Recursive syntax checks, frontend/CSS hygiene, path check, and zero-PII health check
npm test        # Runs test/*.test.mjs in isolated temp directories
npm run verify  # Runs both check and test
```

`test/meter-layout.test.mjs` runs `test/browser/meters.mjs` against a loopback-only fixture using an isolated Chromium profile. It measures rendered widths before, during and after changes (including an interrupted change). No credentials, gateway calls or browser packages are needed. Set `CHROME_BIN` to the executable if Chrome/Chromium is not installed under `/usr/bin`; without it this one test is reported as skipped. `test/panel-refresh.test.mjs` exercises overlapping reads, late replies, account selection and version loading with simulated responses.

## Runtime Files & Permissions

All sensitive state files (`profiles.json`, `cache.json`, `history.jsonl`, `wakeup-state.json`, `codex-wakeup-state.json`, `codex-quota-history.jsonl`, `codex-quota-resets.json`) are enforced at `0600`, and isolated directories (`profiles/`, `.runtime/`) are enforced at `0700`.

Service management:

```bash
systemctl --user restart beszel-agy-proxy.service
systemctl --user status beszel-agy-proxy.service
curl -s http://127.0.0.1:8090/_agy/health
```
