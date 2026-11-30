# pieces-runner

A small Node service that runs Activepieces flows and single piece actions for our Django app,
using only the Activepieces engine and the pieces we choose. No Postgres, Redis or UI. Django owns
clients, connectors, credentials, flow JSONs and run logs; credentials arrive with each request
and are dropped when it ends.

- Why: [docs/PROPOSAL.md](docs/PROPOSAL.md)
- How the engine is driven and which callbacks are stubbed: [NOTES.md](NOTES.md)

## Build

Requirements: Node ≥ 22.15, git, bun 1.4.x (`npm i -g bun@1.4.0`).

```bash
scripts/build.sh          # engine + every piece in runner.config.json, from the pinned ref
npm ci && npm run build   # the runner itself
```

`runner.config.json`:

```json
{ "activepiecesRef": "0.91.0", "pieces": ["gmail", "google-drive", "slack", "twilio", "http", "webhook", "telegram-bot"] }
```

`build.sh` clones the ref into `.build/activepieces`, installs only the packages it needs, bundles
the engine to `engine/main.js`, bundles each piece into `pieces/@activepieces/piece-<name>-<version>/`
and writes `build-manifest.json` (ref, commit, piece versions, build time). It refuses `main`,
`master` and unpinned refs, and fails if a piece is missing or does not build.

## Run

```bash
RUNNER_TOKEN=change-me PORT=8080 npm start
```

| Env | Default | Meaning |
| --- | --- | --- |
| `RUNNER_TOKEN` | (required) | Bearer token every request must send |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Listen address |
| `ENGINE_POOL_SIZE` | `2` | Warm engine processes |
| `ENGINE_MAX_JOBS` | `1` | Jobs per engine before it is replaced (`0` = never) |
| `ENGINE_MEMORY_MB` | `256` | `--max-old-space-size` per engine |
| `JOB_TIMEOUT_MS` | `60000` | Per-job timeout |
| `DJANGO_STORE_URL` / `DJANGO_STORE_TOKEN` | unset | Where store-piece entries go; in-memory per run when unset |
| `PUBLIC_URL` | `http://localhost/api/` | Public base URL pieces see as the server URL (must end in `/api/`) |
| `OAUTH_<PIECE>_CLIENT_ID` / `_CLIENT_SECRET` | unset | Optional fallback OAuth app per piece, e.g. `OAUTH_GOOGLE_DRIVE_CLIENT_ID`. Request values win |

Docker (internal network only, healthcheck included):

```bash
RUNNER_TOKEN=change-me docker compose up -d --build
docker compose build --build-arg ACTIVEPIECES_REF=0.91.0 --build-arg PIECES=http,gmail,webhook
```

## API

Every request needs `Authorization: Bearer $RUNNER_TOKEN`. Errors are
`{ "ok": false, "error": "...", "step": "<step or null>" }` with 400 (bad input), 401, 404
(piece/action not installed), 422 (the action ran and failed), 503 (all engines busy) or 504 (timeout).

`POST /run-action`

```json
{ "piece": "slack", "action": "send_channel_message",
  "props": { "channel": "C123", "text": "hi" },
  "auth": { "access_token": "xoxb-..." },
  "clientId": "client-42" }
```
→ `{ "ok": true, "output": { ... }, "durationMs": 812 }`

`auth` is either the typed connection value (`{"type": "SECRET_TEXT", "secret_text": "..."}`) or
the bare value, shaped from the piece's auth type: a string for SECRET_TEXT, `{username, password}`
for BASIC_AUTH (twilio), the field object for CUSTOM_AUTH, `{access_token, ...}` for OAuth2.

`POST /run-flow`

```json
{ "flow": { "trigger": { "...exported flow..." } },
  "triggerPayload": { "body": { "orderId": 7 }, "headers": {}, "queryParams": {} },
  "connections": { "client-42-gmail": { "access_token": "ya29..." } },
  "runId": "run-123", "clientId": "client-42" }
```
→ `{ "ok": true, "runId": "run-123", "status": "SUCCEEDED", "steps": { ... }, "durationMs": 640 }`.
A failed flow returns HTTP 200 with `ok: false`, `status: "FAILED"` and `failedStep`.
Steps reference connections as `{{connections['client-42-gmail']}}`; a flow can only use the
connections sent with that request. Step inputs in the response have `auth` redacted.

`POST /validate-auth` `{piece, auth}` → `{ok: true, valid, error?}`. Runs the piece's own
auth check through the engine. A piece that declares no check answers `valid: true`.

### OAuth2 (stateless)

The runner never stores client secrets or tokens. Django sends them and stores what comes back.

`POST /oauth/authorize-url`

```json
{ "piece": "gmail", "clientId": "123.apps.googleusercontent.com",
  "redirectUrl": "https://app.example.com/oauth/callback/", "state": "<random, kept in the session>",
  "props": { "subdomain": "acme" }, "scopes": ["optional subset of the piece's scopes"] }
```
→ `{ "ok": true, "url": "https://accounts.google.com/...", "codeVerifier": "<only for PKCE pieces>", "grantType": "authorization_code" }`

Built from the piece's metadata the same way Activepieces does it: `access_type=offline`,
`prompt=consent` (or the piece's own `prompt`/`omit`), the piece's `extra` params, PKCE (plain or
S256) when the piece asks for it, and `{placeholder}` props in `authUrl`/`tokenUrl`/`scope`
(a missing required one is a 400 naming the field).

`POST /oauth/exchange`

```json
{ "piece": "gmail", "clientId": "...", "clientSecret": "...",
  "redirectUrl": "https://app.example.com/oauth/callback/", "code": "<from the callback>",
  "codeVerifier": "<if authorize-url returned one>", "props": {} }
```
→ `{ "ok": true, "connection": { "type": "OAUTH2", "access_token", "refresh_token", "expires_in", "claimed_at", "token_type", "scope", "data", "token_url", "client_id", "client_secret", "redirect_url", "grant_type", "authorization_method", "props" } }`

Store `connection` encrypted and pass it unchanged as `auth` (`/run-action`) or in `connections`
(`/run-flow`). Client-credentials pieces: call `/oauth/exchange` without `code` (no popup).
The client is sent in the body or a Basic header, as the piece declares.
A vendor error comes back as `{ok: false, error: "Token request failed (invalid_grant): ...", details: {oauthError, vendorStatus}}`
(400 for `invalid_grant`, 502 otherwise).

`POST /oauth/refresh` `{piece, connection, clientSecret?, clientId?, force?}` →
`{ok: true, refreshed, connection}`. Refreshes when the token expires within 15 minutes (or
`force`), keeps the old `refresh_token` if the vendor sends none, and skips connections without a
refresh token. Call it before each run and save `connection` when `refreshed` is true.

`GET /pieces` lists installed pieces with their actions, triggers and props.
`GET /health` returns pool status and the build manifest.

## Django

`python/pieces_client.py` has no dependencies outside the standard library:

```python
from pieces_client import PiecesClient, PiecesStepFailed

client = PiecesClient("http://pieces-runner:8080", token=settings.RUNNER_TOKEN)
client.run("http", "send_request", {"method": "GET", "url": "https://example.com",
                                    "headers": {}, "queryParams": {}, "body_type": "none"})
client.piece("gmail", auth=connector.credentials()).send_email(
    receiver=["a@b.com"], subject="Hi", body_type="plain_text", body="Hello")
result = client.run_flow(flow.json, {"body": request_json}, {"client-42-gmail": creds}, run_id=str(run.id))
```

OAuth2, connection test:

```python
start = client.authorize_url("gmail", client_id, redirect_url, state)   # {"url", "codeVerifier"?}
conn = client.exchange("gmail", client_id, client_secret, redirect_url, code, code_verifier=verifier)
fresh = client.refresh("gmail", conn, client_secret)                     # {"refreshed", "connection"}
client.validate_auth("telegram-bot", "123:abc")                         # {"valid", "error"?}
```

`exchange` and `refresh` are never retried (a code works once; some vendors rotate refresh tokens).

It retries 5xx and network errors with exponential backoff and raises `PiecesBadRequest`,
`PiecesAuthError`, `PiecesNotFound`, `PiecesStepFailed`, `PiecesTimeout` or `PiecesUnavailable`.
Python can't take `from` as a keyword, so call `client.run("gmail", "send_email", {"from": ...})` for that prop.

## Configuration (.env)

What a developer sets, and where. Copy `.env.example`.

**Runner** (this service):

| Setting | Example | Notes |
| --- | --- | --- |
| `RUNNER_TOKEN` | long random string | Required. The same value goes in Django |
| `PORT` | `8080` | |
| `ENGINE_POOL_SIZE`, `ENGINE_MAX_JOBS`, `ENGINE_MEMORY_MB`, `JOB_TIMEOUT_MS` | `2`, `1`, `256`, `60000` | Pool size, jobs per engine, heap cap, per-job timeout |
| `PUBLIC_URL` | `https://app.example.com/api/` | Optional |
| `DJANGO_STORE_URL`, `DJANGO_STORE_TOKEN` | `http://django:8000/api/pieces-store/` | Optional: persist the store piece |
| `OAUTH_<PIECE>_CLIENT_ID`, `OAUTH_<PIECE>_CLIENT_SECRET` | `OAUTH_GMAIL_CLIENT_ID=...` | Optional fallback. Prefer keeping these in Django |

**Django** (the app that calls the runner):

| Setting | Example | Notes |
| --- | --- | --- |
| `RUNNER_URL` | `http://pieces-runner:8080` | Internal address. Never public |
| `RUNNER_TOKEN` | same as above | |
| `OAUTH_REDIRECT_URL` | `https://app.example.com/oauth/callback/` | Public Django callback. Register this exact URL in every vendor's OAuth app |
| Per-vendor client id + secret | Google, Slack, ... | One OAuth app per vendor, registered by you. Keep them in Django (env or an encrypted admin model) and send them per request |
| Encryption key for stored connections | `FIELD_ENCRYPTION_KEY` | Tokens and secrets are stored encrypted in Django |

Network: the runner needs outbound internet (vendor APIs and token endpoints) and must not be
reachable from outside. Only Django talks to it. Put it where it cannot reach internal services
pieces should not call (or set the engine's strict network mode).

## Adding OAuth to Django

1. **Register an OAuth app** with the vendor (e.g. a Google Cloud OAuth client). Set its redirect
   URL to `OAUTH_REDIRECT_URL` and copy the client id and secret into Django.
2. **Start view** (`GET /oauth/<piece>/start/`): make a random `state`, call
   `client.authorize_url(piece, client_id, OAUTH_REDIRECT_URL, state, props=...)`, keep `state`,
   `piece` and `codeVerifier` in the session, redirect the user to `url`. Pieces with
   `{placeholders}` (e.g. a Zendesk subdomain) need those props asked for first.
3. **Callback view** (`GET /oauth/callback/`): check `state` against the session, then
   `conn = client.exchange(piece, client_id, client_secret, OAUTH_REDIRECT_URL, request.GET["code"], code_verifier=...)`.
   On `PiecesBadRequest` show "try connecting again".
4. **Store** `conn` encrypted on the user's connection row. Never send it to the browser.
5. **Before every run**: `res = client.refresh(piece, conn, client_secret)`; if
   `res["refreshed"]`, save `res["connection"]`; then pass the connection as `auth` or in
   `connections`. Optionally `client.validate_auth(piece, conn)` after connecting.

```
browser ──► Django /oauth/gmail/start ──► runner /oauth/authorize-url ──► redirect to Google
Google ──► Django /oauth/callback?code&state ──► runner /oauth/exchange ──► store encrypted
Django run ──► runner /oauth/refresh ──► runner /run-flow (connection in "connections")
```

## Adding a piece

```bash
scripts/add-piece.sh notion   # adds it to runner.config.json and builds only that piece
```

Restart the runner (or rebuild the image) so the registry loads it. Pieces not in
`runner.config.json` are never served, even if they were built.

## Upgrading the ref

1. Set `activepiecesRef` to the new tag or commit.
2. `scripts/build.sh && npm test`. The flow tests run real flows through the new engine.
3. Re-read the engine's socket and callback code against [NOTES.md](NOTES.md) and update it.

## Tests

```bash
npm test                                         # unit + integration (needs a completed build.sh)
python3 -m unittest discover -s python           # Python client
```

Integration tests run the real engine: the http piece against a local mock server, a two-step
webhook → GET → POST flow end to end, a failing step, and a flow that references a connection it
was not given.

## License

MIT, see [LICENSE](LICENSE). The engine, the pieces and `src/oauth/oauth2.ts` come from
Activepieces (MIT, outside its `ee/` folders); see [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
