# Architecture

This document describes how Xena handles a message: the components involved, what each one
is allowed to do, and why the system is built this way. Companion documents go deeper into
single parts: [agents](agents.md), [model routing](model-routing.md),
[memory](memory-system.md), [conversation flow](conversation-flow.md),
[data store](database-schema.md), [deployment](deployment.md), [testing](testing.md) and the
[intelligence audit](intelligence-audit.md).

## The one rule everything else follows

Mentioning something is not asking for it.

"I have to study tomorrow" is a student talking. "Remind me to study tomorrow at 6" is a
student asking. The first must never create a reminder; the second must. Before this work,
actions were triggered by keywords, so the first sentence could create a record nobody asked
for. The whole architecture exists to make that impossible while keeping the conversation
natural:

1. A message is **understood** in its context (what was asked before, what Xena is waiting
   for, what the discussion is about).
2. Whether it may **change anything** is decided by deterministic code that looks for
   evidence of a request. A model's opinion is an input to that decision, never the decision.
3. Operations run through **tools** that validate input, check ownership and report what the
   store actually did.
4. The reply is built from **what the tools confirmed**, so Xena cannot say "done" about
   something that did not happen.

## Components

```
                       ┌───────────────────────────────────────────────────────────┐
  chat / voice ──────► │ Central Orchestrator   orchestration/CentralOrchestrator  │
  HTTP (server.ts)     │                                                           │
                       │  1 input processing        transcript normalisation       │
                       │  2 context                 memory/ContextManager          │
                       │  3 fast paths              identity answers, yes / no     │
                       │  4 intent                  agents/IntentAgent             │
                       │  5 authorization           orchestration/ActionPolicy     │
                       │  6 topics, complexity      memory/TopicTracker, complexity│
                       │  7 agent under contract    agents/* + AgentContracts      │
                       │  8 reply                   ResponseAgent / Conversation   │
                       │  9 persistence, memory     state store, MemoryAgent       │
                       └───────┬───────────────────────────┬───────────────────────┘
                               │                           │
                    ┌──────────▼──────────┐     ┌──────────▼──────────┐
                    │ Tool Registry       │     │ Model Router        │
                    │ tools/ToolRegistry  │     │ orchestration/      │
                    │ permission → owner  │     │ ModelRouter         │
                    │ → validation →      │     │ task → candidates,  │
                    │ handler → output    │     │ timeouts, retries,  │
                    │ check → log         │     │ fallback, breaker   │
                    └──────────┬──────────┘     └──────────┬──────────┘
                               │                           │
                    ┌──────────▼──────────┐     ┌──────────▼──────────┐
                    │ Data layer          │     │ Providers           │
                    │ server/db.ts (JSON) │     │ Gemini, Anthropic   │
                    │ + change events     │     │ providers/*         │
                    └──────────┬──────────┘     └─────────────────────┘
                               │
                    ┌──────────▼──────────┐
                    │ Notification engine │  services/NotificationScheduler
                    │ schedule rows +     │  jobs/NotificationWorker
                    │ polling worker      │
                    └─────────────────────┘
```

| Component | File | Responsibility |
|---|---|---|
| Central Orchestrator | `backend/orchestration/CentralOrchestrator.ts` | Runs one turn end to end. Owns the order of the steps, turn de-duplication, the per-user lock and the trace. |
| Intent Agent | `backend/agents/IntentAgent.ts`, `intentHeuristics.ts` | Classifies the message and extracts entities. Triage skips the model for plain conversation; deterministic grammar is the fallback when no model answers. |
| Action Policy | `backend/orchestration/ActionPolicy.ts` | The only place that decides whether a record may be created, changed or deleted. |
| Topic Tracker | `backend/memory/TopicTracker.ts` | Topic threads (active, suspended), parked requests, focus entities. |
| Complexity | `backend/orchestration/complexity.ts` | Rates a request 0-4 from observable properties; the level picks the model tier. |
| Agents | `backend/agents/*.ts` | Reminder, Event, Planning, Study Tracking, Vault (action agents); Conversation, Response, Memory. Declared in `orchestration/AgentRegistry.ts`. |
| Agent contracts | `backend/orchestration/AgentContracts.ts` | Validates every agent result before it is used: shape, identity, tool allow-list, evidence for "completed", a pending request behind every question. |
| Tool Registry | `backend/tools/ToolRegistry.ts`, `backend/tools/*Tools.ts` | 21 tools with input and output schemas. Checks permission, user, input, idempotency; logs every call. |
| Model Router | `backend/orchestration/ModelRouter.ts` | Maps a task to an ordered list of models, applies timeouts, retries, provider fallback and a circuit breaker. |
| Providers | `backend/providers/*.ts` | Gemini and Anthropic adapters behind one interface; error classification. |
| Context Manager | `backend/memory/ContextManager.ts` | Builds the context package for a turn: timezone and local time, state, window, summary, records. |
| Memory | `backend/memory/*.ts`, `backend/agents/MemoryAgent.ts` | Conversation state, rolling summary, historical retrieval, learned preferences. |
| Notification engine | `backend/services/NotificationScheduler.ts`, `backend/jobs/NotificationWorker.ts` | One persistent row per notification to deliver; a worker polls the store. No in-memory timers. |
| Observability | `backend/observability/*.ts` | One trace per turn (stages, model calls, tool calls, decision), latency percentiles, failure classes. |
| Data layer | `backend/server/db.ts` | The JSON store: atomic writes, read cache, write batching, change events. |

## What may act, and on what evidence

The policy runs after intent detection and before any agent. For an operation that would
change a record it returns one of four decisions.

| Decision | Meaning | What Xena does |
|---|---|---|
| `not_applicable` | Read-only or conversation | Runs; nothing can change. |
| `authorized` | There is evidence the student asked | The agent runs. |
| `blocked_not_explicit` | The operation was mentioned, not requested | Nothing runs. Xena answers naturally and offers ("Do you want me to…?"). |
| `blocked_low_confidence` | Requested, but the classification is unsure | Nothing runs. Xena asks for confirmation. |

Evidence that authorizes an operation:

- **a.** The message is phrased as a request: an imperative, "can you…", "please…",
  "remind me…", "Vault: …". Checked by code (`hasExplicitRequestMarker`) in English and
  French, independently of any model.
- **b.** The message answers a clarification Xena asked about a request already made.
- **c.** The student accepts an offer: a stored one, or one Xena made in its previous reply.
- **d.** The message is nothing but a time or a date, said in the turn right after Xena
  created or changed a reminder or event ("At 8 PM"). It may adjust that record only.

A model's confidence can only take authorization away. It can never grant it: a model that
is 100% sure "I have to study for my exam tomorrow" is a reminder request is overruled,
because the sentence carries no request.

The same rule applies when no model is available. The deterministic classifier finds command
grammar ("plan my week" inside "I should plan my week at some point"), and then requires the
sentence to be phrased as a request before reporting it as one.

## Why an operation's result can be trusted

- Agents never write to the store. They call tools.
- A tool call is refused unless the agent is on that tool's allow-list, the user id is a real
  user, and the input passes its schema. Every tool filters by the calling student's id, so a
  record belonging to someone else is "not found".
- Tools that create or delete a record read the store back before reporting success. A tool
  call is one write to the store, however many collections it touches; a failed write is a
  failed tool.
- An agent result that says `completed` without a successful write behind it is rejected by
  the contract check, and the student is told the operation did not go through.
- The reply for a simple result is a template filled from the tool's output. When a model
  phrases a reply, it is given only the verified results; a reply that claims a completed
  operation in a turn where nothing was written is replaced (or, if it was already streamed,
  corrected in the same message).

## Failure behaviour

| What fails | What happens |
|---|---|
| The fast model | The router tries the next candidate (another model, then the other provider). |
| Every model, during classification | Deterministic grammar classifies. Explicit commands still work; everything else is conversation. |
| Every model, during conversation | An honest short reply; the turn is marked `degraded`. Nothing is invented. |
| A tool | The agent reports `failed`; the reply says it could not be done. Nothing is claimed. |
| Anything unexpected inside a turn | The turn ends with "Something went wrong… Nothing was changed", status `error`. |
| The same turn sent twice | Answered from the first execution (`clientTurnId`), never run twice. |
| The process restarts | Pending notifications are rows in the store; the worker picks them up again. |

## Switches

| Variable | Effect |
|---|---|
| `XENA_ORCHESTRATOR=off` | Routes chat through the previous pipeline, untouched. |
| `XENA_NOTIFICATION_ENGINE=legacy` | Does not start the scheduler and worker. |
| `XENA_RESPONSE_GENERATION=template` | Never calls a model to phrase a confirmation. |

## What this architecture does not do

Stated plainly, so nobody assumes otherwise:

- The store is one JSON file. There is no database, no Row Level Security and no real
  authentication: the HTTP layer serves one implicit user. Isolation between students is
  enforced in the tools and tested there, but nothing in front of the API proves who is
  calling.
- Notifications reach the student through an in-app inbox polled by the open app. There is
  no push delivery when the app is closed.
- The live native-audio voice conversation streams a model's speech directly; the truth
  guard covers text replies and spoken confirmations of actions, not that open stream.
- Model quality and real latency have not been measured here: no provider key was available
  while building. See [testing](testing.md) for what is and is not measured.
