# Model routing

This document describes how the orchestration engine chooses a language model for each call:
the list of model tasks, the provider and model tried for each one, the timeouts and retry
limits, what happens when a model fails, and the environment variables that change any of
it. It also explains how to check that the configured model identifiers exist and what the
system does when no provider key is set. Everything here is read from the code; the source
files are linked below.

## Where the code lives

| File | Role |
|---|---|
| [`backend/providers/modelConfig.ts`](../backend/providers/modelConfig.ts) | Tasks, default models, routes, timeouts, retry limits. All resolved from environment variables. |
| [`backend/orchestration/ModelRouter.ts`](../backend/orchestration/ModelRouter.ts) | Runs a task: candidate order, timeouts, retries, fallback, circuit breaker. |
| [`backend/providers/errors.ts`](../backend/providers/errors.ts) | Error kinds shared by both providers and how long each one takes a model out of rotation. |
| [`backend/providers/GeminiProvider.ts`](../backend/providers/GeminiProvider.ts), [`AnthropicProvider.ts`](../backend/providers/AnthropicProvider.ts) | Vendor adapters behind the `ModelProvider` interface ([`types.ts`](../backend/providers/types.ts)). |
| [`backend/orchestration/complexity.ts`](../backend/orchestration/complexity.ts) | Complexity level 0-4 of a request and the conversation task it maps to. |
| [`backend/orchestration/index.ts`](../backend/orchestration/index.ts) | Wires the real providers; `verifyConfiguredModels()`. |
| [`backend/scripts/verify-models.ts`](../backend/scripts/verify-models.ts) | `npm run models:verify`. |

Agents ask the router for a **task** (`router.generateText('summarization', ...)`). They
never name a model. The router is the only code that turns a task into a provider call.

Scope: this applies to the orchestration engine only. `backend/server/gemini.ts` (the voice
functions and the legacy chat pipeline) creates its own Gemini client and keeps its own
model list. It does not go through the router, and apart from `GEMINI_API_KEY` none of the
variables below affect it.

## Default models

Identifiers are copied verbatim from `buildConfig()` in `modelConfig.ts`. They are
configuration values, not guaranteed to exist at the provider: see "Verifying configured
models".

| Variable | Default | Tier |
|---|---|---|
| `GEMINI_MODEL_FAST` | `gemini-3.1-flash-lite` | fast |
| `GEMINI_MODEL_DEFAULT` | `gemini-flash-latest` | standard |
| `GEMINI_MODEL_ADVANCED` | `gemini-3.8-flash` | advanced |
| `ANTHROPIC_MODEL_FAST` | `claude-haiku-5-5` | fast |
| `ANTHROPIC_MODEL_COMPLEX` | `claude-opus-5-5` | complex |

## Tasks and default routes

There are nine tasks (`MODEL_TASKS`). Candidates are tried left to right. Timeouts are in
milliseconds.

| Task | Used by | Default order (`provider:model`) | Timeout per attempt | Total budget | Max output tokens | Effort |
|---|---|---|---|---|---|---|
| `intent_classification` | Intent agent | `gemini:gemini-3.1-flash-lite`, `gemini:gemini-flash-latest`, `anthropic:claude-haiku-5-5` | 4000 | 10000 | 2048 | low |
| `simple_conversation` | Conversation agent, level 0 | `gemini:gemini-3.1-flash-lite`, `gemini:gemini-flash-latest`, `anthropic:claude-haiku-5-5` | 20000 | 30000 | 1024 | low |
| `conversation` | Conversation agent, default | `gemini:gemini-flash-latest`, `gemini:gemini-3.1-flash-lite`, `anthropic:claude-haiku-5-5` | 20000 | 30000 | 4096 | low |
| `response_generation` | Response agent | `gemini:gemini-3.1-flash-lite`, `gemini:gemini-flash-latest`, `anthropic:claude-haiku-5-5` | 8000 | 12000 | 2048 | low |
| `summarization` | Rolling summary (Memory agent) | `gemini:gemini-3.1-flash-lite`, `gemini:gemini-flash-latest`, `anthropic:claude-haiku-5-5` | 15000 | 30000 | 2048 | low |
| `memory_extraction` | Preference learning (Memory agent) | `gemini:gemini-3.1-flash-lite`, `anthropic:claude-haiku-5-5` | 15000 | 15000 | 1024 | low |
| `ambiguity_resolution` | Intent agent, escalation | `anthropic:claude-opus-5-5`, `gemini:gemini-3.8-flash`, `gemini:gemini-flash-latest` | 30000 | 60000 | 4096 | medium |
| `complex_planning` | Planning agent, task proposal | `anthropic:claude-opus-5-5`, `gemini:gemini-3.8-flash`, `gemini:gemini-flash-latest` | 60000 | 90000 | 16000 | high |
| `complex_reasoning` | Conversation agent, hard questions | `anthropic:claude-opus-5-5`, `gemini:gemini-3.8-flash`, `gemini:gemini-flash-latest` | 60000 | 90000 | 16000 | high |

The timeouts come from five variables, and the total budget is a fixed multiple of the
timeout: intent (x2.5), conversation (x1.5), response (x1.5), summary (x2 for
`summarization`, x1 for `memory_extraction`), complex (x1.5; `ambiguity_resolution` uses
half the complex timeout per attempt and the full value as its budget).

## Which task a request gets

- **Intent agent.** Plain conversation is recognised by a triage step and never reaches a
  model. Otherwise `intent_classification` runs. It escalates once to
  `ambiguity_resolution` when escalation is enabled, the confidence is below
  `XENA_ESCALATION_CONFIDENCE_THRESHOLD`, and the result would change a record, asks for
  clarification, or contains additional actions.
- **Conversation agent.** Uses the complexity level (next section).
- **Response agent.** Calls `response_generation` only when phrasing needs a model: several
  results, a result marked for synthesis, or a language without templates (templates exist
  in English and French). In the default `auto` mode spoken (voice) confirmations do not
  use a model. `XENA_RESPONSE_GENERATION=template` disables the call, `model` forces it.
  When the turn has used 60% of `XENA_TURN_BUDGET_MS` and templates exist for the language,
  the call is skipped.
- **Planning agent.** Calls `complex_planning` only to propose a task breakdown, when the
  classifier rated the request complex, when the tasks are derived from study data, or when
  six or more tasks were listed. Placing blocks in the day is always deterministic.
- **Memory agent.** `summarization` and `memory_extraction` run in the background after the
  reply was sent.

## Complexity levels

`assessComplexity()` computes a level from the message itself and from the classifier's
result. It is not a model call.

| Level | Meaning | Main signals |
|---|---|---|
| 0 | Simple interaction | Greeting or thanks, or a conversational message of three words or fewer without a question mark |
| 1 | Simple understanding | Default: one clear request |
| 2 | Contextual reasoning | Refers to earlier context ("it", "that", "instead"), answers a pending question, resumes a topic, classifier says `moderate`, or asks for reasoning in at least eight words |
| 3 | Advanced reasoning | Three or more tasks, two or more operations, two or more constraint words, or classifier says `complex` |
| 4 | High complexity | Level 3 plus one of: 60+ words, 6+ tasks, 3+ operations, or 4+ constraints with 3+ tasks |

`conversationTaskFor()` then maps a conversational reply to a task:

| Condition | Task |
|---|---|
| Level 0 | `simple_conversation` |
| Level 3 or 4, intent is `general_question`, and the text asks for reasoning ("explain why", "compare", ...) | `complex_reasoning` |
| Everything else | `conversation` |

## How the router runs a task

1. **Candidates.** The route for the task is filtered: duplicates removed, providers without
   credentials dropped, models marked as not served dropped, models with an open circuit
   dropped. If nothing is left, `AllModelsFailedError` is thrown with an empty failure list
   (`noneAvailable` is true).
2. **Attempt.** Each attempt gets `min(task timeout, remaining total budget)`. Before every
   attempt the router stops with `AllModelsFailedError` if `XENA_MODEL_MAX_ATTEMPTS` is
   reached or less than 250 ms of the total budget remains.
3. **Failure.** The error is classified into a kind (table below) and recorded. If the kind
   has a circuit duration, that `provider:model` is taken out of rotation for that long.
   For `auth` and `not_configured` the circuit covers **every model of that provider**: a
   rejected key fails them all, so none is tried again until the circuit closes, on this
   turn or the next.
4. **Same-model retry.** A `network`, `server` or `invalid_output` failure is retried on the
   same model, up to `XENA_MODEL_TRANSIENT_RETRIES` times, after a 150-350 ms pause. A retry
   is only allowed if every remaining candidate still keeps one attempt.
5. **Provider skip.** After a `timeout`, `network`, `auth` or `not_configured` failure the
   other models of the same provider are skipped for this task; the router goes straight to
   the other provider.
6. **Next candidate.** Otherwise the next candidate is tried. When the list is exhausted,
   `AllModelsFailedError` carries every failure as `provider:model=kind`.

Two cases stop immediately, without fallback:

- **`aborted`** (the caller cancelled): the provider error is rethrown.
- **Streaming after the first chunk.** `streamText()` allows fallback only while nothing has
  been sent to `onChunk`. Once text has reached the student, a failure is surfaced instead
  of starting a second model.

Circuits and the "not served" list are held in memory per router instance. A restart
clears them.

## Error kinds

| Kind | Typical source | Same-model retry | Circuit open for | Skips the provider |
|---|---|---|---|---|
| `not_configured` | No credentials | No | 10 min | Yes |
| `auth` | HTTP 401, 403 | No | 10 min | Yes |
| `rate_limit` | HTTP 429 | No | Provider's retry delay (max 5 min), else 30 s | No |
| `quota_exhausted` | HTTP 429 with quota or billing wording; Anthropic 402 | No | Provider's retry delay (max 6 h), else 1 h | No |
| `timeout` | Attempt deadline, HTTP 408, 504 | No | None | Yes |
| `overloaded` | HTTP 503, 529 | No | 15 s | No |
| `server` | Other HTTP 5xx | Yes | None | No |
| `network` | Connection failure | Yes | None | Yes, after the retry |
| `invalid_request` | HTTP 400, 413, 422 | No | None | No |
| `model_not_found` | HTTP 404 | No | 1 h | No |
| `refusal` | Claude `stop_reason: "refusal"` | No | None | No |
| `invalid_output` | Empty text, non-JSON, schema validation failure, truncated structured output | Yes | None | No |
| `aborted` | Caller cancelled | Stops the task | None | - |
| `unknown` | Anything else | No | None | No |

`isTransient()` returns true for `network`, `server` and `overloaded`. `overloaded` is not
retried on the same model in practice because it opens a 15-second circuit.

## Provider adapters

**Gemini** (`@google/genai`). Configured when `GEMINI_API_KEY` is set and is not the
placeholder `MY_GEMINI_API_KEY`. Effort `low` sets the thinking level to low; other effort
values send no thinking configuration. Structured output uses
`responseMimeType: 'application/json'` with a JSON Schema generated from the Zod schema; the
reply is parsed and validated again with Zod. The per-attempt timeout is an abort signal
that distinguishes a timeout from a caller cancellation.

**Anthropic** (`@anthropic-ai/sdk`). Configured when `ANTHROPIC_API_KEY` or
`ANTHROPIC_AUTH_TOKEN` is set (the adapter also accepts the federation variables it checks
in `isConfigured()`). The SDK's own retries are disabled (`maxRetries: 0`); the router owns
retries. No `temperature`, `top_p` or `top_k` is sent. Depth is set with
`output_config.effort`. Structured output uses `output_config.format` (`zodOutputFormat`)
through `messages.parse`, and the parsed result is validated again. A reply with
`stop_reason: "refusal"` becomes a `refusal` error, and a structured reply cut off by
`max_tokens` becomes `invalid_output`.

Server-side fallback: when `ANTHROPIC_SERVER_FALLBACKS` is true and the model identifier
matches `^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$`, requests go through the beta
endpoint with `betas: ['server-side-fallback-2026-07-01']` and `fallbacks: 'default'`. With
the default identifiers this applies to `claude-opus-5-5` and not to `claude-haiku-5-5`.

## Environment variables

Values are read once and cached (`getAIConfig()`); a change needs a restart. Numbers outside
the allowed range are clamped.

| Variable | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY` | none | Enables the Gemini provider. |
| `ANTHROPIC_API_KEY` | none | Enables the Anthropic provider. |
| `GEMINI_MODEL_FAST`, `GEMINI_MODEL_DEFAULT`, `GEMINI_MODEL_ADVANCED` | see "Default models" | Gemini identifiers per tier. |
| `ANTHROPIC_MODEL_FAST`, `ANTHROPIC_MODEL_COMPLEX` | see "Default models" | Claude identifiers per tier. |
| `ANTHROPIC_SERVER_FALLBACKS` | `true` | Server-side fallback on supported Claude models. `0`, `false`, `off`, `no` disable it. |
| `XENA_ROUTE_<TASK>` | unset | Replaces the route of one task. `<TASK>` is the task name in upper case, for example `XENA_ROUTE_CONVERSATION`. |
| `XENA_TIMEOUT_INTENT_MS` | 4000 (500-60000) | Per-attempt timeout for `intent_classification`. |
| `XENA_TIMEOUT_CONVERSATION_MS` | 20000 (1000-120000) | `simple_conversation`, `conversation`. |
| `XENA_TIMEOUT_RESPONSE_MS` | 8000 (1000-60000) | `response_generation`. |
| `XENA_TIMEOUT_SUMMARY_MS` | 15000 (1000-120000) | `summarization`, `memory_extraction`. |
| `XENA_TIMEOUT_COMPLEX_MS` | 60000 (5000-300000) | `complex_planning`, `complex_reasoning`; half of it for `ambiguity_resolution`. |
| `XENA_MODEL_TRANSIENT_RETRIES` | 1 (0-3) | Extra tries on the same model. |
| `XENA_MODEL_MAX_ATTEMPTS` | 4 (1-8) | Hard cap on attempts for one task, across all candidates. |
| `XENA_INTENT_ESCALATION` | `true` | Allows the escalation to `ambiguity_resolution`. |
| `XENA_ESCALATION_CONFIDENCE_THRESHOLD` | 0.55 | Confidence below which escalation is considered. |
| `XENA_RESPONSE_GENERATION` | `auto` | `auto`, `model` or `template`. |
| `XENA_TURN_BUDGET_MS` | 12000 | Turn latency budget used to skip optional phrasing. |

Route override format: a comma-separated list of `provider:model`, in order of preference.
`provider` must be `gemini` or `anthropic`. Invalid entries are dropped; if none is valid
the default route is kept. Example from `.env.example`:

```
XENA_ROUTE_CONVERSATION="gemini:gemini-flash-latest,anthropic:claude-haiku-5-5"
```

## Verifying configured models

```
npm run models:verify
```

The script needs `GEMINI_API_KEY` and/or `ANTHROPIC_API_KEY`. It asks each configured
provider for its model list and prints `OK` or `MISSING` for every identifier used by a
route, with the tasks that use it. It changes nothing and uses a temporary data directory.
It exits with code 1 if an identifier is missing or a configured provider could not be
reached. A provider without credentials is reported as disabled and is not counted as a
problem.

The same check runs at server start and logs lines prefixed `[XENA_MODELS]`. It is
report-only: every current caller passes `apply = false`, so no model is removed from
rotation by the check itself. A model that does not exist fails its first call with
`model_not_found`, which opens its circuit for one hour. `GET /api/debug/models` returns the
same report (see [deployment](deployment.md)).

## No provider key: deterministic mode

With no key, every route is empty and `router.hasModelFor(task)` is false. Agents check this
before calling a model:

- The Intent agent uses its deterministic grammar (`classifyOffline`).
- The Conversation agent answers with a local reply: a greeting responder, or a reply built
  from the student's stored data.
- The Response agent sends the agents' own verified summaries.
- The rolling summary falls back to an extractive summary; preference learning is skipped.
- The Planning agent builds plans without a model proposal.

Explicit commands (create, update, delete, list) still work. When keys exist but every model
fails, the Intent agent falls back to the same grammar, and the Conversation agent tells the
student it cannot reach its language model; the turn is reported with status `degraded`.

## Observability

Every attempt is recorded with task, provider, model, attempt number, fallback index, status
or error kind, latency, token counts and whether it was streamed. Every record goes to the
`model_usage_logs` stream; attempts made during a user turn carry that turn's request id,
background calls carry the request id `background`.
`GET /api/debug/orchestrator` shows each route with a state per candidate: `ready`,
`provider_not_configured`, `model_not_served` or `circuit_open:<kind>`.
