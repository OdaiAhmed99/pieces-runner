# Engine notes (Activepieces 0.91.0, commit da4410d1bf6212054e55805a98d566ff1b9310b2)

What the runner was built around, read from the source at the pinned ref. Re-check this file
whenever `activepiecesRef` changes.

## How the build differs from the brief

- **No Nx.** At 0.91.0 the monorepo uses bun workspaces + turbo. The engine is one esbuild bundle
  (`packages/server/engine/esbuild.config.mjs` → `dist/packages/engine/main.js`, ~0.5 MB). Pieces
  build with `tsc` via `turbo run build --filter=<piece>` (which also builds pieces-framework,
  pieces-common, shared and core-*), then the official CLI bundler
  (`activepieces pieces bundle`) inlines workspace and third-party code into one `src/index.js`.
  A dependency that cannot be inlined (native addon, dynamic require) stays in the bundle's
  `package.json` and `build.sh` installs it with npm (google-drive has one today).
- **Piece layout.** The engine resolves a piece as
  `<AP_CUSTOM_PIECES_PATHS>/pieces/<packageName>-<version>/package.json` (`main` → bundle), see
  `engine/src/lib/helper/piece-loader.ts`. So pieces live at
  `pieces/@activepieces/piece-<name>-<version>/`, not `pieces/<name>/`.
- **Node 22, not 20.** The engine calls `zlib.zstdCompress` / `zstdDecompress` (run logs, file
  downloads). Node 20 has neither (checked: `typeof zlib.zstdCompress` is `undefined` on
  node:20-slim), so the image uses `node:22.23.5-slim` (needs ≥ 22.15).
- **webhook piece added to the default list.** On BEGIN the engine always calls the trigger piece's
  `onStart` hook (`flow-executor.ts` → `triggerHelper.executeOnStart`), even though the trigger
  itself is not executed. Flows that start with "Catch Webhook" therefore need
  `@activepieces/piece-webhook` installed. Any other trigger piece used by a flow must be installed too.

## How the engine receives operations

Socket.io, not stdin or files.

1. The runner (`src/engine-client.ts`) starts a socket.io **server** on `127.0.0.1:<random>` at
   path `/worker/ws`, websocket transport only.
2. It forks `engine/main.js` with `--no-node-snapshot --expose-gc --max-old-space-size=<ENGINE_MEMORY_MB>`
   and env `SANDBOX_ID`, `AP_SANDBOX_WS_PORT`, `AP_SANDBOX_WS_TOKEN`, `AP_CUSTOM_PIECES_PATHS`,
   `AP_EXECUTION_MODE=UNSANDBOXED`, `AP_BASE_CODE_DIRECTORY`. No runner secrets are passed.
3. The engine connects as a socket.io **client** with `auth: {sandboxId, connectionToken}`. The
   server rejects any handshake whose token doesn't match the slot it spawned.
4. RPC envelope (`packages/core/execution/src/lib/engine/rpc.ts`): the runner emits
   `'rpc'` with `{method: 'executeOperation', payload: {operationType, operation}}` and waits for
   the ack, which is an `EngineResponse` `{status: 'OK'|'INTERNAL_ERROR'|..., response, error?}`.
   Handler errors come back as `{__rpcError, __rpcApError?}`.
5. The engine emits `'rpc-notify'` (`stdout`, `stderr`) and may call worker RPC
   `forceReinstallPiece` on `'rpc'`; the runner refuses it (pieces are baked into the image).
6. The engine exits on socket disconnect and after 60 s without a connection.

Operation types used: `EXTRACT_PIECE_METADATA` (startup, once per piece), `EXECUTE_ACTION`
(`/run-action`), `EXECUTE_FLOW` with `executionType: BEGIN`, `executeTrigger: false` and an
inline trigger payload (`/run-flow`).

**Pool.** `ENGINE_POOL_SIZE` engines are pre-forked and kept warm. An engine can serve several
operations, but module-level state (progress reporter, caches) survives between them, so by default
each engine runs one job and is replaced (`ENGINE_MAX_JOBS=1`). A job that times out
(`JOB_TIMEOUT_MS`, default 60 s) or loses its socket gets its engine SIGKILLed.

## Callbacks the engine makes (internalApiUrl)

`internalApiUrl` is `src/callbacks.ts`, a second Fastify app bound to `127.0.0.1` only. Every
call carries the per-run engine token (Bearer header, or `?token=` for files); the token maps to one
run's scope, which is dropped (with its credentials) when the run ends.

| Endpoint | Used for | Runner behaviour |
| --- | --- | --- |
| `GET v1/worker/app-connections/:externalId` | `{{connections['x']}}` and step `auth` | Serves only the connections sent with this run; 404 otherwise |
| `GET v1/worker/project` | `ctx.project.externalId` | Returns `{id, externalId}` = clientId |
| `PUT/GET v1/files/:id?token=` | run log (zstd), large step outputs (slices), payload refs | In-memory per run; the run log is decoded into the `/run-flow` response |
| `POST v1/engine/run-logs` | final status, failed step | Stored; drives `status` / `failedStep` |
| `POST v1/engine/run-progress` | test-mode step updates | Stored, not returned |
| `POST v1/engine/step-progress` | streaming output | Stored, not returned |
| `POST v1/engine/flow-response` | "Return response" webhook step | Stored, not returned yet |
| `GET/POST/DELETE v1/store-entries` | Storage piece, `ctx.store` | Forwarded to `DJANGO_STORE_URL` when set (`?projectId=&key=`), else in-memory per run |
| `GET v1/engine/populated-flows` | `ctx.flows.list()` | Empty page |
| `GET v1/worker/variables/:name` | `{{variables...}}` | 404 (not supported) |
| `POST v1/worker/oidc-token` | OIDC auth pieces | 404 (not supported) |
| `POST v1/engine/ai-router` | AI router steps | 400 (not available) |
| `POST v1/waitpoints` | Delay / approval / wait steps | 400 (paused flows are out of scope) |

Unsupported endpoints return 4xx on purpose: the engine's `retryFetch` retries 5xx.

## Flow JSON notes

- Accepted shapes: `flow.trigger`, `flow.template.trigger`, `flow.version.trigger`,
  `flow.flowVersion.trigger`, `flow.flows[0].trigger`.
- Every piece step's `pieceVersion` is rewritten to the installed version, so a flow exported with
  `~0.13.0` runs on whatever this build has. A step whose piece is not installed is rejected (404).
- Step references at this ref read the step's view `{output, error}`:
  `{{trigger.output.body.x}}`, `{{step_1.output.body.name}}`. Export flows from an Activepieces
  version whose syntax matches the pinned engine.
- Expressions that are not plain property paths are evaluated in isolated-vm, which the image does
  not install. Code steps and script expressions are not supported.

## Known limits

- OAuth2 tokens are used as given. The runner never refreshes them; Django does.
- `ctx.auth` for multi-auth pieces (gmail, slack, google-drive): a bare credential is shaped as the
  first auth type the piece declares (OAuth2). Send a typed value (`{type: 'CUSTOM_AUTH', props}`)
  to pick another.
- Gmail `send_email` without `from` calls Google's userinfo API, which answered "missing
  required authentication credential" with a token that `send_email` itself sent correctly. Pass `from`,
  or check the gmail piece with a real token before you rely on it.
- Piece code can `console.log` whatever it likes; engine output goes to the runner's stdout.
  The runner never logs request bodies.
