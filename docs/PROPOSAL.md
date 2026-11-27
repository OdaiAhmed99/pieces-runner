# Why a Lightweight Pieces Runner: Who, Why and How to Migrate

We should replace our full Activepieces platform with a small engine-only runner beside Django. It costs less, keeps client credentials in one place and is simpler to run, while flows run at the same speed.

## Who benefits

| Who | What they gain |
| --- | --- |
| The company | Lower server cost: one small container instead of a second platform with its own database and Redis |
| Back-end developers | One Python API for many services, all state in Django and no second system to learn or debug |
| DevOps | One deploy, one database to back up and one less system to upgrade and monitor |
| Clients | One-click connectors in our app, with their credentials kept only in our system and used only for their own flows |
| Admins and support | Each client's flow JSON and run logs in Django admin, so issues are found in one place |
| Security and compliance | No shared platform account holding every client's credentials |

## Why we should do it

1. **Cost.** The full platform needs its own server, Postgres, Redis and workers, idling at about 1 to 2 GB or more. The runner idles at about 100 to 200 MB.
2. **One source of truth.** Clients, connectors, credentials, flows and logs all live in Django. There's nothing to keep in sync.
3. **Safer multi-tenancy.** Each run receives only that client's credentials, so one client's flow can't use another client's connection.
4. **Simpler operations.** There are fewer moving parts, fewer upgrades and fewer things to fail at 3 a.m.
5. **Same integrations.** We keep the Activepieces engine and pieces, so we lose none of the connectors.
6. **Flows as code.** Flow JSONs can be versioned in Git, reviewed and rolled back.

What it is not: faster. Each run takes the same time, because the engine and the external APIs are the same.

## Full platform vs lightweight runner

| | Full platform | Lightweight runner |
| --- | --- | --- |
| Infrastructure | Separate server, Postgres, Redis, workers | One small Node container |
| Idle memory | About 1 to 2 GB or more | About 100 to 200 MB |
| Credentials | In the platform, tracked by Django too | Only in Django |
| Client isolation | All connections in one admin account | Per run, per client |
| Flow builder UI | Built in | Use the cloud builder, export JSON |
| Webhooks and events | Built in | Through Django URLs and signals |
| Scheduled and polling triggers | Built in | Celery Beat (extra work) |
| Paused or approval flows | Built in | Not supported at first |
| Upgrades | Whole platform | Pinned engine and pieces only |
| Per-run speed | Same | Same, plus a few ms |

The full platform wins only if we rely heavily on polling triggers, long-paused flows or non-developers building flows inside our own install.

## How to migrate from our current platform

1. **Take stock.** List every flow running on the current platform, with its trigger type, the pieces it uses and which client owns it. Mark any flow that uses polling, schedules, delays or approvals.
2. **Export flows.** Export each flow's JSON and store it in Django against its client, in a Flow model with client, JSON, trigger type, version and active flag.
3. **Move connections.** Recreate each client's connections in Django's Connector model, with encrypted credentials. For OAuth apps, have clients reconnect once through our app, and Django refreshes tokens from then on.
4. **Build the runner.** Follow the agent brief: engine and chosen pieces from a pinned ref, the /run-flow and /run-action endpoints, and stubbed callbacks.
5. **Wire the triggers.**
   - Webhooks: a Django URL per flow loads the JSON and calls /run-flow.
   - Events: Django signals or Celery tasks call the runner.
   - Schedules: Celery Beat picks up due flows.
6. **Run both side by side.** Send each migrated flow to both systems, or compare their outputs on test data, until the results match.
7. **Switch client by client.** Flip a per-client flag so their flows go through the runner. Keep the old platform as a fallback for a few weeks.
8. **Shut down the platform.** Once all flows have moved and nothing calls it, remove its server, database and Redis.

## Risks and how we handle them

- **Flows that need polling or pausing:** keep those on the old platform until Celery support is ready, or redesign them as webhooks.
- **Engine changes between versions:** pin the ref and run the flow tests before every upgrade.
- **Licence:** confirm that the Activepieces licence covers the engine and the pieces we bundle.
- **Visibility:** add run logs, timeouts and alerts in Django from day one.
