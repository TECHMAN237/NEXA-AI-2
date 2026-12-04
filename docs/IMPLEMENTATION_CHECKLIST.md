# XENA AI 2.0 — Implementation Checklist

Persistent record of what has been done and what remains, so work can resume from this
file in any later session. Branch: `feature/xena-multi-agent-orchestration`.

Legend: `[x]` done and covered by automated tests · `[~]` done, not verifiable in this
environment (needs live credentials or a browser) · `[ ]` not done.

---

## Mission 01 — Multi-agent orchestration, multi-model routing, conversational memory

### Phase 1 — Repository audit
- [x] Repository cloned, history inspected, feature branch created
- [x] Backend, frontend, data layer and existing AI integration audited
- [x] Findings recorded in `docs/architecture.md` (section "What was found")

### Phase 2 — Architecture design
- [x] Central Orchestrator, Agent Registry, Model Router, Context Manager, Tool Registry
- [x] Shared contracts (`backend/orchestration/types.ts`), structured intent schema
- [x] Migration strategy: additive collections, feature flag, no destructive change

### Phase 3 — Conversation engine
- [x] Intent Detection Agent (model + deterministic fallback)
- [x] Explicit-action authorization gate with deterministic veto
- [x] Conversation Agent (no tools, truth guard)
- [x] Persisted conversation state (pending question, last record handled)
- [x] Rolling summaries, relevance-filtered context
- [x] Unintended action execution fixed (root cause: keyword rules creating records)

### Phase 4 — Multi-model engine
- [x] Provider-neutral interface; Gemini and Anthropic adapters
- [x] Model Router: per-task routes, timeouts, bounded retries, circuit breaker, fallback
- [x] Latency and token tracking per model call
- [~] Live calls to Gemini and Claude (no API keys were available where this was built)

### Phase 5 — Specialized agents
- [x] Reminder · Event · Planning · Study Tracking · Vault · Memory · Response

### Phase 6 — Action and notification engine
- [x] 21 tools: schemas, validation, per-agent permissions, ownership, duplicate prevention
- [x] Persistent `scheduled_notifications`: several offsets per reminder, event advance notices
- [x] Worker: at-most-once delivery, retries with backoff, missed handling, delivery logs
- [x] Timezone-aware scheduling; recurrence
- [~] In-app notification inbox in the UI (compiles and builds; not exercised in a browser)
- [ ] Push delivery while the app is closed (no push infrastructure exists: needs a service
      worker plus VAPID or FCM credentials)

### Phase 7 — Integration and optimization
- [x] Chat endpoints (`/api/chat`, `/message`, `/stream`, `/live`, `/live/stream`) wired
- [x] Automated tests and regression run; lint and builds clean
- [~] Real latency (p50/p95) — measurable via `/api/debug/metrics` and `npm run eval:intent`
      once keys are configured; only orchestration overhead could be measured here

### Phase 8 — Delivery
- [x] Commits pushed to the feature branch; no secrets committed
- [x] Documentation under `docs/`

---

## Mission 02 — Conversational intelligence and orchestration optimization

See `docs/intelligence-audit.md` for the audit and `docs/testing.md` for the benchmark.
Status is kept up to date at the end of each working session in the section below.

### Status
_(updated at the end of each session — see the latest commit touching this file)_

---

## Known limitations (carried forward)

1. **Single implicit user.** The backend keeps one global "current user" and the frontend
   sends no identity. Every orchestration component takes an explicit user id and enforces
   ownership, so real authentication can be added without touching the engine — but until
   it is, the deployment is single-user.
2. **JSON file store.** Data lives in `data/db.json`. It is rewritten on each change and is
   lost on hosts with ephemeral disks unless `XENA_DATA_DIR` points at a persistent volume.
   There is no Supabase project and no row-level security in this repository.
3. **No background push.** Notifications reach the student through the in-app inbox when
   the app is open or next opened.
4. **Model identifiers unverified live.** They are configuration, checked at boot and by
   `npm run models:verify`, but that check could not be run without credentials.
5. **Live voice conversation** (native Gemini audio) is not covered by the truth guard,
   because its audio is produced directly by the model.
