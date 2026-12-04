# Testing

This document explains how Xena's backend is tested: the commands, what each test file
covers, how the scripted model providers work and what they can and cannot prove, how the
conversation benchmark is organised and how to add a scenario to it, and how the live
evaluation against real models differs from the rest. Pass counts and latency figures are
not given here; they are produced by running the suite.

## Commands

Run from the repository root.

| Command | What it does | API key needed |
|---|---|---|
| `npm test` | Runs every `backend/tests/*.test.ts` | No |
| `npm run benchmark` | Runs every benchmark scenario and prints a summary per category | No |
| `npm run benchmark -- --write` | Same, and writes `docs/benchmark-report.md` | No |
| `npm run benchmark -- <category>` | Runs one category (`reminders`) or the scenarios whose id starts with the argument (`voice-03`) | No |
| `npm run benchmark -- --dump <category>` | Prints every turn as it runs; useful while writing scenarios | No |
| `npm run benchmark -- --json` | Prints the full report as JSON | No |
| `npm run eval:intent` | Classifies a fixed list of messages with the real configured models | **Yes** |

`npm test` runs `node --import tsx --test --test-concurrency=1 tests/*.test.ts` inside
`backend/`: Node's built-in test runner with `node:assert/strict`, TypeScript loaded through
`tsx`, one file at a time. The benchmark exits with code 1 when a scenario fails. `--write`
is ignored on a partial run, because the report must cover the whole dataset.

The frontend has no test script. `npm run lint` type-checks it.

## Test environment

[`backend/tests/setup.ts`](../backend/tests/setup.ts) must be the first import of every test
file. Before any application module loads, it:

- points `XENA_DATA_DIR` at a new temporary directory, removed when the process exits;
- sets `XENA_DISABLE_LOG_FILES=true`;
- empties `GEMINI_API_KEY`, `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN`;
- sets `XENA_DEFAULT_TIMEZONE=Africa/Douala`;
- removes `XENA_ORCHESTRATOR` and `XENA_RESPONSE_GENERATION` so the defaults apply.

Tests therefore never touch the real `db.json` and cannot call a real model.

## Scripted providers

[`backend/tests/helpers.ts`](../backend/tests/helpers.ts) defines `ScriptedProvider`, a
stand-in that implements the same `ModelProvider` interface as the Gemini and Anthropic
adapters. A test decides what "the model" returns and inspects the calls afterwards.

| Member | Use |
|---|---|
| `configured` | Whether the provider reports credentials |
| `textReply` | Text returned for text and streaming calls (a string or a function of the call) |
| `structuredReply` | Object returned for structured calls; validated against the request's Zod schema, and a mismatch becomes an `invalid_output` error |
| `failWith` | Make every call, or selected calls, fail with a provider error kind (`server`, `auth`, `rate_limit`, ...) |
| `delayMs` | Simulated latency; exceeding the attempt timeout raises `timeout` |
| `calls`, `callsOf()` | Every call received: kind, model, system prompt, messages, schema name |

`createHarness({ models, classify })` builds a real `CentralOrchestrator` wired to two
scripted providers named `gemini` and `anthropic`. `models` is `both`, `gemini`, `anthropic`
or `none` (no provider configured: deterministic mode). `classify` supplies the intent
classification the scripted model returns for a message; `classification()` and `entities()`
build schema-valid values. `createUser()` creates a fresh user so tests do not depend on
seed data or on each other.

What this means:

- Everything around the model is real: orchestrator, agents, authorization policy, tools,
  conversation state, summaries, the data layer, the notification scheduler and worker.
- **Model quality is not measured.** The verdict of a model is whatever the test scripted,
  including deliberately wrong ones used to test the safeguards.
- **Real latency is not measured.** There is no network and no model time in a run.
- The real provider adapters and the Express routes in `server.ts` are not exercised: the
  tests call the orchestrator, tool registry, scheduler and worker directly.

## Test files

| File | Covers |
|---|---|
| [`intent.test.ts`](../backend/tests/intent.test.ts) | Reference intent scenarios with no model reachable (statements create nothing, missing details are asked for, offers, Vault save and retrieve, updates by reference); the heuristics (request markers, triage, French commands, notification lead times); and the model path (veto of a wrongly reported explicit request, low-confidence confirmation, dates resolved by the parser, ambiguous hours, several operations in one message). |
| [`conversational-intelligence.test.ts`](../backend/tests/conversational-intelligence.test.ts) | Conversation versus action; a reminder assembled over several messages one question at a time; corrections to a pending request; confirmation before a destructive action on an inferred target; spoken self-correction; an offer made in conversation being accepted or lapsing. |
| [`conversation-memory.test.ts`](../backend/tests/conversation-memory.test.ts) | Long conversations (bounded window, rolling summary, summarisation that is occasional rather than per message, extractive summary without a model); isolation between users and between conversations; relevance-filtered context, credentials never loaded, stored content passed as delimited data. |
| [`context-and-routing.test.ts`](../backend/tests/context-and-routing.test.ts) | Topic switching and resumption; token-bounded window and historical retrieval; complexity levels 0-4 and the task each maps to; routing of greetings and hard questions, with fallback; the action authorization policy; plan follow-ups (relative edits, explaining a plan); tone and voice style hints. |
| [`model-router.test.ts`](../backend/tests/model-router.test.ts) | The router: identifiers from configuration, per-task route override, fallback in both directions, skipped unconfigured provider, bounded typed failure, circuit breaker, one transient retry, per-attempt timeout, streaming fallback only before the first text, invalid structured output, attempt records. Also model usage per turn type and behaviour when one or every provider is down. |
| [`notifications.test.ts`](../backend/tests/notifications.test.ts) | Scheduling (offsets, timezone, changes and deletions, idempotent re-sync, event notices, events without a time); the worker (deliver once, alert already raised by the client, retry with backoff then failed, missed, recurrence, per-user inbox); notifications created through conversation. |
| [`tools-security.test.ts`](../backend/tests/tools-security.test.ts) | Tool registry: required tools and schemas, per-agent allow-lists, refusal without a real user, input validation, ownership across users, duplicate prevention, idempotency within a turn, clean errors. Study and planning tools: data reported as recorded, plan constraints, plans that do not fit, plan edits. |
| [`voice.test.ts`](../backend/tests/voice.test.ts) | Voice channel: spoken statements create nothing, spoken commands behave like typed ones, spoken dates and times, replies without Markdown, context shared with chat, the mis-heard "volt", the live-audio mode where the orchestrator acts without generating the reply, turn de-duplication, French end to end. |
| [`benchmark.test.ts`](../backend/tests/benchmark.test.ts) | Runs the whole conversation benchmark as a regression gate (next section). |

## Conversation benchmark

Source: [`backend/benchmark/dsl.ts`](../backend/benchmark/dsl.ts) (scenario language),
[`backend/benchmark/runner.ts`](../backend/benchmark/runner.ts) (execution and report),
[`backend/benchmark/scenarios/`](../backend/benchmark/scenarios) (the dataset),
[`backend/scripts/run-benchmark.ts`](../backend/scripts/run-benchmark.ts) (command line).

### Scenarios

A **scenario** is a whole conversation: the student's messages in order and what must be
true after each one (what Xena understood, what it did, what it stored, what it said). The
runner executes each scenario against the real orchestrator with scripted providers. Every
scenario starts with an empty store and its own new user, so order does not matter.

A **negative scenario** is a conversation in which nothing may happen. After every turn the
runner checks that reminders, events, Vault notes and plans are byte-for-byte unchanged and
that no agent reported a completed record-changing operation.

Scenario ids are `<category>-<NN>`, assigned in load order. The dataset has a version,
`DATASET_VERSION` in `dsl.ts`.

### The 20 categories

From `CATEGORIES` in `dsl.ts`.

| # | Key | Label | File |
|---|---|---|---|
| 1 | `greetings` | Simple greetings | `scenarios/conversation.ts` |
| 2 | `natural` | Natural conversations | `scenarios/conversation.ts` |
| 3 | `long` | Long conversations | `scenarios/conversation.ts` |
| 4 | `topic_switch` | Topic switching | `scenarios/conversation.ts` |
| 5 | `topic_resume` | Topic resumption | `scenarios/conversation.ts` |
| 6 | `ambiguous` | Ambiguous requests | `scenarios/understanding.ts` |
| 7 | `multi_message` | Multi-message commands | `scenarios/understanding.ts` |
| 8 | `corrections` | Corrections | `scenarios/understanding.ts` |
| 9 | `follow_up` | Follow-up questions | `scenarios/understanding.ts` |
| 10 | `reminders` | Reminder management | `scenarios/modules.ts` |
| 11 | `events` | Event management | `scenarios/modules.ts` |
| 12 | `planning` | Planning | `scenarios/modules.ts` |
| 13 | `study` | Study Tracking | `scenarios/modules.ts` |
| 14 | `vault` | Vault | `scenarios/modules.ts` |
| 15 | `voice` | Voice interactions | `scenarios/robustness.ts` |
| 16 | `multilingual` | Multilingual conversations | `scenarios/robustness.ts` |
| 17 | `context` | Context retrieval | `scenarios/robustness.ts` |
| 18 | `fallback` | Model fallback | `scenarios/robustness.ts` |
| 19 | `multi_agent` | Multi-agent collaboration | `scenarios/robustness.ts` |
| 20 | `failed_ops` | Failed operations | `scenarios/robustness.ts` |

### Failure classes

Each failed expectation is labelled with a root-cause class (`FAILURE_CLASSES`). The class
depends on which check failed; a scenario can override it with `failureClass`.

| Class | Default for |
|---|---|
| `intent_failure` | `intent`, `gate`, and the "nothing may change" checks |
| `agent_delegation_failure` | `outcome`, `outcomes` |
| `tool_execution_failure` | Record counts, `hasReminder` / `hasEvent` / `hasVault`, an exception during the scenario |
| `response_generation_failure` | `reply`, `replyNot` |
| `context_failure` | `pending`, a custom `check`, the scenario's `after` check |
| `provider_failure` | `status` |
| `memory_failure`, `model_selection_failure`, `voice_transcription_failure` | Only when a scenario names them (`checkClass`, `afterClass`, `failureClass`) |

### Adding a scenario

Add it to the end of its category's list in the matching file under `scenarios/`, and bump
`DATASET_VERSION` when the set changes. Two builders exist:

```ts
scenario('reminders', 'A reminder with a date and a time is created', [
  { say: 'Remind me to call the registrar tomorrow at 10 AM.',
    outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '10:00' } }
]),

negative('natural', '"I have to study tomorrow." must not create a reminder', [
  { say: 'I have to study tomorrow.', reminders: 0 }
])
```

`scenario(category, name, turns, options?)` takes turn specs. `negative(...)` takes turn
specs or plain strings and marks the scenario as negative.

Fields of a turn spec (`TurnSpec`). Only `say` is required.

| Field | Meaning |
|---|---|
| `say` | The student's message |
| `voice` | Send through the voice channel |
| `extra` | Extra `TurnInput` fields (for example `onChunk`) |
| `before` | Runs just before the message is sent |
| `intent` | Expected operation (one name or a list of accepted names) |
| `outcome` | Outcome of the first agent result; `'none'` means no agent ran |
| `outcomes` | Outcomes of every agent result, in order |
| `gate` | Expected decision of the authorization gate |
| `reply`, `replyNot` | Patterns the reply must, or must not, match |
| `reminders`, `events`, `vault`, `plans` | Record counts after the turn |
| `hasReminder`, `hasEvent`, `hasVault` | A record matching `title`, `date`, `time`, `location`, `content`, `repeat` must exist |
| `pending` | Intent of the open request after the turn, or `null` |
| `status` | Turn status: `ok`, `degraded`, `error` |
| `unchanged` | This turn must not create, change or delete any record |
| `check`, `checkClass` | Free-form check returning a description of what is wrong, and its failure class |

Scenario options (`ScenarioOptions`): `models` (default `none`), `classify` (scripted intent
classification per message), `replies` (scripted conversation replies, used in order),
`fail` (provider error kind per provider), `env` (configuration overrides, restored
afterwards), `setup`, `after` / `afterClass`, `cleanup`, `failureClass`.

Helpers exported by `dsl.ts`: `D` (dates such as `D.today`, `D.tomorrow`, `D.friday`,
`D.inDays(n)`), `byMessage()` (choose a classification by matching the message),
`lastSystem()` and `lastMessages()` (inspect the last conversation-model call),
`blockMinutes()`.

### Report and regression gate

`npm run benchmark -- --write` produces `docs/benchmark-report.md`: totals, a table per
category, latency per turn, model calls per turn, failures by class and the list of
scenarios. The latency in that report is orchestration overhead only.

`benchmark.test.ts` runs the same dataset inside `npm test`. It asserts that every scenario
passes and that the dataset keeps a minimum shape: at least 150 scenarios with unique ids,
20 categories with at least 6 scenarios each, at least 40 negative scenarios, and at least
half of the scenarios spanning several turns.

## Live evaluation

```
npm run eval:intent
```

[`backend/scripts/eval-intent.ts`](../backend/scripts/eval-intent.ts) is the only check
that calls real models. It needs `GEMINI_API_KEY` and/or `ANTHROPIC_API_KEY` and exits with
code 2 if no model is available for intent classification. It sends a fixed list of English
and French messages to the Intent agent (skipping the triage shortcut), and prints the
detected intent per case, the accuracy, how many cases would have acted without an explicit
request, and the classification latency. Each case is a billed model call. It uses a
temporary data directory and writes nothing to the application store.

Use it, together with `npm run models:verify` (see [model routing](model-routing.md)), when
provider keys or model identifiers change.
