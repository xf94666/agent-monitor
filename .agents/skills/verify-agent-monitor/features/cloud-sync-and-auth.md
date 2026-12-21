# Cloud sync and unified auth

`cloud.mjs` is the relay between the local pusher, auth-center, and the mobile page: it accepts authenticated snapshots, serves the mobile state after token verification, proxies login/logout/account APIs, and hosts `mobile.html`.

## Sub-features

- `cloud-ingest` authenticated snapshot ingest with `X-Monitor-Key`/Bearer and optional gzip.
- `cloud-state` mobile state fetch with `Authorization: Bearer` verified through auth-center `app=agent-monitor`.
- `cloud-auth-proxy` `/api/v1/auth/{login,logout,me,change-password,change-name,status}` proxying.
- `cloud-incremental` state revision/epoch/etag incremental sync and legacy fallback.
- `cloud-desktop-presence` `desktopOnline` computed from `lastSeenAt` freshness (default 60000ms, overridable by `MONITOR_DESKTOP_ONLINE_TIMEOUT_MS`), included on full/incremental/unchanged `/api/v1/state` and `/api/v1/health` responses; ETag embeds online bit + `lastSeenAt`.
- `local-pusher` gzip snapshot push on change plus 20s heartbeat, env/push.json config precedence.

## How to get to it (user POV)

- Login on the mobile page posts to `/monitor/api/v1/auth/login`; the page then polls `/monitor/api/v1/state` and displays tasks.
- The local monitor pushes snapshots to `https://<server>/monitor/api/v1/ingest` using `push.json` or environment variables.
- Mobile clients read `desktopOnline` (plus `lastSeenAt`) from `/api/v1/state` and `/api/v1/health` to render the three connection states; the hosted page title is「任务进度监控程序」.
- Account changes (password/name/status) go through the same `/monitor/api/v1/auth/*` endpoints.

## Driving it with repo tests

Preconditions:

- Repo root `D:\Code\Project\vibe\agent-monitor`; tests start their own fake auth-center and `cloud.mjs` child process on dynamic ports.
- Do not use production cloud data or real credentials for verification.

- **Cloud sync API.** Run `node tests/cloud-sync-test.mjs` (exit 0; PASS 20 / FAIL 0). Covers ingest auth/gzip, state token verification, auth proxy and mobile hosting.
- **Incremental sync.** Run `node tests/cloud-incremental-test.mjs` (exit 0; 10/0) and `node tests/full-chain-test.mjs` (5/0).
- **Pusher compatibility.** Run `node tests/pusher-incremental-test.mjs` (6/0) and `node tests/pusher-legacy-test.mjs` (3/0).
- **Mobile integration.** Run `node tests/mobile-auth-flow-test.mjs` (56/0) and `node tests/mobile-buttons-e2e-test.mjs` (142/0) for real-browser login/state/account flows.
- **Desktop online presence.** Run `node tests/cloud-desktop-offline-test.mjs` (exit 0, 7/0). Uses a real `cloud.mjs` child process with short `MONITOR_DESKTOP_ONLINE_TIMEOUT_MS` to exercise fresh→online, stale→offline, no-record→offline, env parsing (ms / `Ns` / invalid fallback), ETag change on online flip/lastSeenAt update (old `If-None-Match` must not 304) and 304 when unchanged, and restart recovery from `store.receivedAt`. Adjacent: `node tests/cloud-sync-test.mjs` (20/0), `node tests/cloud-incremental-test.mjs` (10/0), `node tests/full-chain-test.mjs` (5/0). Production proof after deploy: `/api/v1/health` contains `desktopOnline:true` and `/` has `<title>任务进度监控程序</title>` (see `tmp/final-evidence/`).
- **Evidence.** Keep the full test stdout and exit codes; for production-boundary behavior, verify the fake auth-center received the expected proxied request and the relay returned the same JSON shape.

## Gotchas

- Production cloud serves under `/monitor/*` via Caddy; tests use dynamic local ports and must not hit production.
- The mobile page discovers native bridge via `window.AndroidHost`; cloud tests run without the bridge and must cover the no-bridge hints.
- Never log tokens or credentials; use `Authorization: Bearer <token>` and avoid printing real secrets in evidence.
- Incremental state with null-ish `stateRev`/`stateEpoch` must fall back to full polling for old servers.
- `desktopOnline` must be recomputed per request from `lastSeenAt`; never cache it stale. The ETag must include the online bit and `lastSeenAt` so flipping presence or refreshing the heartbeat invalidates old `If-None-Match` values instead of returning 304.
- The default 60000ms timeout is verified by the default-path test without sleeping a full minute; behavior tests override `MONITOR_DESKTOP_ONLINE_TIMEOUT_MS` (e.g. `1s`). Do not hard-code a shorter production default to speed tests.
- Production restart recovers `lastSeenAt` from stored `store.receivedAt`; with no stored snapshot it stays `0`/offline. Deploy both `cloud.mjs` and `mobile.html` (owners `quizbook:quizbook` / `root:root`) and restart `agent-monitor-cloud.service`, then compare SHA-256 hashes with the local files.