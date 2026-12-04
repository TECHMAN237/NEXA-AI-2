# Deployment

This document explains how to run Xena locally, how to build and start it for production,
which environment variables exist, which switches roll back the orchestration layer, and
what to check before and after a deploy. It also lists the operational limits that are
visible in the code. It reports the deployment files that exist in the repository and says
so where a setting cannot be confirmed from the repository.

## What is in the repository

| Item | Status |
|---|---|
| [`package.json`](../package.json) | npm workspaces: `frontend`, `backend` |
| [`backend/`](../backend) | Express + TypeScript server, entry [`backend/server.ts`](../backend/server.ts) |
| [`frontend/`](../frontend) | React + Vite single-page app |
| [`vercel.json`](../vercel.json), [`frontend/vercel.json`](../frontend/vercel.json) | Present (frontend hosting) |
| `render.yaml`, `Dockerfile`, `Procfile`, CI workflows | **Not present** |

The backend's Render service is referenced only by its URL in the two `vercel.json` files.
Its build command, start command, environment and disks are configured outside the
repository and could not be checked for this document.

## Commands

Run from the repository root.

| Command | What it runs |
|---|---|
| `npm run dev` | `tsx backend/server.ts`: API and frontend (through Vite middleware) in one process |
| `npm run build` | `vite build` in `frontend/`, then `esbuild` bundles the backend to `backend/dist/server.cjs` |
| `npm start` | `node backend/dist/server.cjs` |
| `npm run lint` | `tsc --noEmit` for the frontend and the backend |
| `npm test` | Backend test suite (see [testing](testing.md)) |
| `npm run models:verify` | Checks configured model identifiers against the providers (see [model routing](model-routing.md)) |
| `npm run benchmark`, `npm run eval:intent` | Conversation benchmark; live intent evaluation |

## Local setup

1. `npm install` at the repository root.
2. Copy [`.env.example`](../.env.example) to `.env` in the repository root and set
   `GEMINI_API_KEY`. `ANTHROPIC_API_KEY` is optional. `.env*` files are git-ignored.
3. `npm run dev`, then open `http://localhost:3000`.

The server starts without any key: chat then runs in deterministic mode (see
[model routing](model-routing.md)). The voice functions in `backend/server/gemini.ts` read
`GEMINI_API_KEY` directly.

`.env` is loaded by `dotenv` from the process working directory
([`backend/server/env.ts`](../backend/server/env.ts)). `npm run dev` and `npm start` run
from the root. `models:verify`, `eval:intent`, `test` and `benchmark` are run with
`--prefix backend`, so their working directory is `backend/`.

## Build and start

```
npm run build
NODE_ENV=production npm start
```

- **Port.** The server listens on `0.0.0.0:3000`. The port is a constant in `server.ts`; a
  `PORT` environment variable is not read.
- **Static files.** With `NODE_ENV=production` the server serves the first directory that
  exists among `frontend/dist`, `../frontend/dist` and `dist` (relative to the working
  directory), with an `index.html` fallback. If none exists, only the API is served and
  `GET /` returns a JSON status.
- **Without `NODE_ENV=production`** the server starts Vite in middleware mode when a
  `frontend` directory is found. Set the variable on the host.
- **Dependencies.** The backend bundle is built with `--packages=external`, so
  `node_modules` must be installed where it runs. `server.ts` imports `vite` at the top
  level and `vite` is a devDependency of the backend: the install on the host has to include
  devDependencies.
- **Data directory.** `data/` under the working directory unless `XENA_DATA_DIR` is set (see
  [data store](database-schema.md)).

## What starts with the server

1. `dotenv` loads `.env` if present.
2. The data store is initialised (the file is created with seed data if missing).
3. Express starts listening and logs whether the orchestration engine is on.
4. The notification engine starts. By default the scheduler subscribes to record changes
   and the worker polls every `XENA_NOTIFICATION_WORKER_INTERVAL_MS`; its first pass runs
   immediately and rebuilds the schedule from existing reminders and events. With
   `XENA_NOTIFICATION_ENGINE=legacy` the previous in-process reminder loop starts instead.
5. Configured model identifiers are checked against the providers. This only logs
   (`[XENA_MODELS] ...`); it never blocks startup.

## Frontend hosting (Vercel)

Root `vercel.json`: build command `npm run build --prefix frontend`, output directory
`frontend/dist`, and two rewrites. `frontend/vercel.json` holds the same rewrites without
build settings.

| Source | Destination |
|---|---|
| `/api/:path*` | `https://nexa-ai-2-eo01.onrender.com/api/:path*` |
| `/(.*)` | `/index.html` |

The browser calls `/api/...` on its own origin and Vercel forwards to the backend. The
backend URL is hardcoded in both files; changing the backend host means editing both.

[`frontend/src/config/api.ts`](../frontend/src/config/api.ts) uses same-origin paths on
`localhost`, `*.vercel.app` and `*.run.app`. On any other host it uses `VITE_API_URL` if
that was set at build time.

## Environment variables

Groups follow `.env.example`. Defaults are applied in
[`backend/providers/modelConfig.ts`](../backend/providers/modelConfig.ts). Values are read
once at startup; a change needs a restart.

**No variable is required for the process to start.** For normal operation set
`GEMINI_API_KEY`; on a host set `NODE_ENV=production` and `XENA_DATA_DIR`.

| Group | Variables | Meaning |
|---|---|---|
| AI providers | `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` | Provider credentials. Backend only. Claude is optional. |
| Model identifiers | `GEMINI_MODEL_FAST`, `GEMINI_MODEL_DEFAULT`, `GEMINI_MODEL_ADVANCED`, `ANTHROPIC_MODEL_COMPLEX`, `ANTHROPIC_MODEL_FAST`, `ANTHROPIC_SERVER_FALLBACKS`, `XENA_ROUTE_<TASK>` | Which model serves which task. See [model routing](model-routing.md). |
| Orchestration engine | `XENA_ORCHESTRATOR`, `XENA_RESPONSE_GENERATION`, `XENA_ACTION_CONFIDENCE_THRESHOLD`, `XENA_ESCALATION_CONFIDENCE_THRESHOLD`, `XENA_INTENT_ESCALATION` | Engine on/off, how confirmations are phrased, confidence limits for acting and for escalating. |
| | `XENA_TIMEOUT_INTENT_MS`, `XENA_TIMEOUT_CONVERSATION_MS`, `XENA_TIMEOUT_RESPONSE_MS`, `XENA_TIMEOUT_SUMMARY_MS`, `XENA_TIMEOUT_COMPLEX_MS`, `XENA_MODEL_TRANSIENT_RETRIES`, `XENA_MODEL_MAX_ATTEMPTS` | Model call timeouts and attempt limits. |
| | `XENA_CHAT_RATE_LIMIT_PER_MINUTE`, `XENA_TURN_DEDUPE_WINDOW_MS`, `XENA_TURN_BUDGET_MS` | Chat rate limit (0 disables), how long a retried turn is answered from its first run, latency budget of a turn. |
| Conversation memory | `XENA_CONTEXT_WINDOW_MESSAGES`, `XENA_CONTEXT_WINDOW_TOKENS`, `XENA_SUMMARY_TRIGGER_MESSAGES`, `XENA_SUMMARY_TRIGGER_TOKENS`, `XENA_SUMMARY_MAX_CHARS`, `XENA_PENDING_ACTION_TTL_MINUTES`, `XENA_PREFERENCE_EXTRACTION` | Size of the short-term window, when the rolling summary is refreshed and how large it may be, how long an unanswered question stays open, background preference learning. |
| Time and notifications | `XENA_DEFAULT_TIMEZONE`, `XENA_DEFAULT_REMINDER_OFFSETS_MINUTES`, `XENA_DEFAULT_EVENT_OFFSETS_MINUTES`, `XENA_UNTIMED_EVENT_NOTIFICATION_HOUR` | Fallback timezone, default notification lead times, notification hour for events without a time. |
| | `XENA_NOTIFICATION_WORKER_INTERVAL_MS`, `XENA_NOTIFICATION_MAX_ATTEMPTS`, `XENA_NOTIFICATION_MAX_LATENESS_MINUTES`, `XENA_NOTIFICATION_ENGINE` | Worker polling interval, delivery attempts, lateness after which a notification is recorded as missed, legacy switch. |
| Storage, observability, debugging | `XENA_DATA_DIR`, `XENA_DEBUG_TOKEN`, `XENA_LOG_SALT`, `XENA_DISABLE_LOG_FILES` | Data directory, token enabling the debug endpoints, salt for the hashed user reference in logs, keep logs in memory only. |
| Application | `APP_URL` | Listed in `.env.example`. No code in `backend/` or `frontend/` reads it. |

Read by the code but not listed in `.env.example`: `NODE_ENV` (server), `VITE_API_URL`
(frontend build), `DISABLE_HMR` (Vite dev server), and `ANTHROPIC_AUTH_TOKEN` plus the
federation variables checked by the Anthropic adapter.

## Rollback switches

| Variable | Effect |
|---|---|
| `XENA_ORCHESTRATOR=off` | `/api/chat`, `/api/chat/message`, `/api/chat/stream`, `/api/chat/live` and `/api/chat/live/stream` use the previous chat pipeline. Any other value, or no value, keeps the engine on. |
| `XENA_NOTIFICATION_ENGINE=legacy` | Starts the previous in-process reminder loop. The persistent scheduler and worker are not started, so `scheduled_notifications` is no longer maintained. |
| `XENA_RESPONSE_GENERATION=template` | Confirmations never call a model. |
| `XENA_INTENT_ESCALATION=false`, `XENA_PREFERENCE_EXTRACTION=false`, `ANTHROPIC_SERVER_FALLBACKS=false` | Turn off the escalation call, background preference learning, and Claude server-side fallback. |

No data change is needed for a rollback (see [data store](database-schema.md)). Each switch
takes effect at the next restart.

## Operational endpoints

Notification inbox (current user):

| Endpoint | Purpose |
|---|---|
| `GET /api/notifications/pending` | Delivered in-app notifications the client has not acknowledged: `id`, `title`, `body`, `source_type`, `source_id`, `offset_minutes`, `fire_at` |
| `POST /api/notifications/ack` | Body `{ "ids": [...] }` (at most 100). Returns `{ acknowledged: <count> }` |
| `GET /api/notifications/schedule/:sourceType/:sourceId` | Schedule of one reminder or event: `id`, `offset_minutes`, `fire_at`, `status`, `attempts`. `sourceType` is `event`; any other value means `reminder` |

Debug endpoints, under `/api/debug/*`. They answer 404 unless `XENA_DEBUG_TOKEN` is set, and
403 unless the request carries the same value in the `x-xena-debug-token` header.

| Endpoint | Returns |
|---|---|
| `GET /api/debug/orchestrator` | Engine on/off, routes with the state of each candidate, agents, tool names |
| `GET /api/debug/traces?limit=N` | Recent turn traces and model calls (metadata only) |
| `GET /api/debug/metrics` | Latency summaries, counts by intent and complexity level, model call statistics |
| `GET /api/debug/models` | The model verification report |

Traces and metrics come from in-memory buffers of the last 300 records per stream and are
empty after a restart.

## Pre-deploy checklist

1. `npm run lint`
2. `npm test`
3. `npm run build`
4. `npm run models:verify` with the real provider keys in the environment. It exits with
   code 1 if a configured identifier is not served.
5. On the backend host: `NODE_ENV=production`, the provider keys, and `XENA_DATA_DIR`
   pointing at storage that survives a redeploy.
6. Check that the rewrite destination in both `vercel.json` files is the backend you are
   deploying.
7. After the deploy, read the `[XENA_MODELS]` lines in the startup log, or call
   `GET /api/debug/models`.

## Operational caveats

- **Data can be lost on redeploy.** All data is one JSON file on the backend's local disk.
  The repository contains no Render configuration and mentions no disk, so whether a
  persistent disk is attached could not be confirmed. `.env.example` says to point
  `XENA_DATA_DIR` at a persistent disk in production. Without one, a host with an ephemeral
  filesystem starts again from the seed data.
- **One backend process only.** The file store has no locking, and the rate limiter, turn
  de-duplication, circuit breakers and the current-user variable live in process memory.
- **One implicit user.** The server keeps a single global current user and the frontend
  sends no identity (see [data store](database-schema.md)). The deployment is single-user.
- **In-app notifications only.** The worker writes to a server-side inbox that the open app
  reads through `GET /api/notifications/pending`. There is no push channel: nothing reaches
  a student whose app is closed until they open it again.
- **Notifications need a running process.** Nothing fires while the server is stopped. After
  a restart, due notifications are delivered if they are less than
  `XENA_NOTIFICATION_MAX_LATENESS_MINUTES` late and recorded as missed otherwise.
- **CORS.** The origin check in `server.ts` ends by allowing every origin. Allowed request
  headers are `Content-Type` and `Authorization` only, so a cross-origin browser call cannot
  send `x-xena-debug-token`; use a same-origin call or a non-browser client.
- **Logs.** `agent_execution_logs.jsonl` and `model_usage_logs.jsonl` are written under
  `<data dir>/logs` and rotated at 5 MB, keeping one previous file. They are lost with the
  disk unless it is persistent.
- **Keys stay on the backend.** `.env.example` states that no provider key may be given a
  `VITE_` prefix. Note that `frontend/src/ai/providers/GeminiProvider.ts` contains code that
  would read `VITE_GEMINI_API_KEY`; do not set that variable.
