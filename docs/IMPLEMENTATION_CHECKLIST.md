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

Legend as above: `[x]` done and tested, `[~]` done as far as possible here, `[ ]` not done.

**Phase 1 — Advanced audit**
- [x] Audit written with evidence, change and guarding test per finding (`docs/intelligence-audit.md`)

**Phase 2 — Conversational architecture**
- [x] Explicit action authorization policy; confidence can never authorize (`ActionPolicy.ts`)
- [x] Offers and confirmations as stored pending requests; an offer lapses after one message
- [x] Agent contracts declared and validated before a result is used (`AgentContracts.ts`)

**Phase 3 — Context engineering and memory**
- [x] Context layers A-F; window bounded by tokens; summary triggered by tokens as well
- [x] Topic threads, parked requests, focus entities (`TopicTracker.ts`)
- [x] Historical retrieval, conservative and per student (`HistoricalRetrieval.ts`)
- [x] A changed preference replaces the outdated one; secrets are never learned

**Phase 4 — Advanced intent resolution**
- [x] Multi-message requests, one question at a time; hesitations leave the question open
- [x] Reference resolution: last record, positions ("the second one"), titles, numbers in names
- [x] Corrections: after an action, during clarification, inside one sentence
- [x] A bare time or date right after an action adjusts that record
- [x] Mention versus command in deterministic mode too (request phrasing required)
- [x] Several commands in one sentence, with or without a model
- [x] Dates that do not exist are asked about, never replaced

**Phase 5 — Dynamic model routing**
- [x] Complexity levels 0-4 mapped to model tiers; triage and templates avoid needless calls
- [x] Latency budget skips optional phrasing; provider-wide circuit on rejected credentials
- [~] Cost and token figures: recorded per call in the trace, not measurable without keys

**Phase 6 — Agent collaboration**
- [x] Planning reads Study Tracking and the calendar; several agents in one turn; partial
      success reported truthfully

**Phase 7 — Natural responses**
- [x] Conversation prompt rewritten; tone hint; varied confirmations; English and French
- [x] French handled end to end (accent-safe matching, dates, titles, places, truth guard)
- [~] Naturalness of model replies: depends on the live model, not measurable here

**Phase 8 — Voice**
- [x] Spoken times, in-utterance self-correction, "volt" for Vault, spoken list style
- [~] Live native-audio stream: actions are gated, the spoken text itself is not guarded

**Phase 9 — Performance and streaming**
- [x] Read cache; write batching (one write per tool call; reply and state together)
- [x] Time to first token, p50/p95/p99, per-level and failure-class metrics
- [~] Real latency: orchestration overhead only; the machine was shared with another job

**Phase 10 — Evaluation, testing, reliability**
- [x] Conversation benchmark: 206 scenarios, 20 categories, 57 negative scenarios, failure
      classification (`backend/benchmark/`, `npm run benchmark`, `docs/benchmark-report.md`)
- [x] Benchmark runs inside `npm test` as a regression gate
- [ ] Live evaluation against real models (`npm run eval:intent`) — needs provider keys

**Phase 11 — Documentation and deployment readiness**
- [x] `docs/`: architecture, agents, model-routing, memory-system, conversation-flow,
      database-schema, deployment, testing, intelligence-audit, benchmark-report
- [ ] Deployed and exercised in a browser — not done in this work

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
6. **No real authentication, and CORS accepts every origin.** See the "What was not fixed"
   table in `docs/intelligence-audit.md` for the full list with reasons.
