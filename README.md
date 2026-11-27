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
{ "activepiecesRef": "0.91.0", "pieces": ["gmail", "google-drive", "slack", "twilio", "http", "webhook"] }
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

It retries 5xx and network errors with exponential backoff and raises `PiecesBadRequest`,
`PiecesAuthError`, `PiecesNotFound`, `PiecesStepFailed`, `PiecesTimeout` or `PiecesUnavailable`.
Python can't take `from` as a keyword, so call `client.run("gmail", "send_email", {"from": ...})` for that prop.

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
