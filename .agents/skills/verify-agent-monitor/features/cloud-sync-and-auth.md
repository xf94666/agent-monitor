# Cloud sync and unified auth

`cloud.mjs` is the relay between the local pusher, auth-center, and the mobile page: it accepts authenticated snapshots, serves the mobile state after token verification, proxies login/logout/account APIs, and hosts `mobile.html`.

## Sub-features

- `cloud-ingest` authenticated snapshot ingest with `X-Monitor-Key`/Bearer and optional gzip.
- `cloud-state` mobile state fetch with `Authorization: Bearer` verified through auth-center `app=agent-monitor`.
- `cloud-auth-proxy` `/api/v1/auth/{login,logout,me,change-password,change-name,status}` proxying.
- `cloud-incremental` state revision/epoch/etag incremental sync and legacy fallback.
- `local-pusher` gzip snapshot push on change plus 20s heartbeat, env/push.json config precedence.

## How to get to it (user POV)

- Login on the mobile page posts to `/monitor/api/v1/auth/login`; the page then polls `/monitor/api/v1/state` and displays tasks.
- The local monitor pushes snapshots to `https://<server>/monitor/api/v1/ingest` using `push.json` or environment variables.
- Account changes (password/name/status) go through the same `/monitor/api/v1/auth/*` endpoints.

## Driving it with repo tests

Preconditions:

- Repo root `D:\Code\Project\vibe\agent-monitor`; tests start their own fake auth-center and `cloud.mjs` child process on dynamic ports.
- Do not use production cloud data or real credentials for verification.

- **Cloud sync API.** Run `node tests/cloud-sync-test.mjs` (exit 0; PASS 20 / FAIL 0). Covers ingest auth/gzip, state token verification, auth proxy and mobile hosting.
- **Incremental sync.** Run `node tests/cloud-incremental-test.mjs` (exit 0; 10/0) and `node tests/full-chain-test.mjs` (5/0).
- **Pusher compatibility.** Run `node tests/pusher-incremental-test.mjs` (6/0) and `node tests/pusher-legacy-test.mjs` (3/0).
- **Mobile integration.** Run `node tests/mobile-auth-flow-test.mjs` (56/0) and `node tests/mobile-buttons-e2e-test.mjs` (142/0) for real-browser login/state/account flows.
- **Evidence.** Keep the full test stdout and exit codes; for production-boundary behavior, verify the fake auth-center received the expected proxied request and the relay returned the same JSON shape.

## Gotchas

- Production cloud serves under `/monitor/*` via Caddy; tests use dynamic local ports and must not hit production.
- The mobile page discovers native bridge via `window.AndroidHost`; cloud tests run without the bridge and must cover the no-bridge hints.
- Never log tokens or credentials; use `Authorization: Bearer <token>` and avoid printing real secrets in evidence.
- Incremental state with null-ish `stateRev`/`stateEpoch` must fall back to full polling for old servers.