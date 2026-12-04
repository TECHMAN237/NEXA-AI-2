# Agents

Xena's work is split between nine logical agents. This document lists them, the contract
each one works under, the tools it may call, and how they cooperate. The declarations live
in one file, [`backend/orchestration/AgentRegistry.ts`](../backend/orchestration/AgentRegistry.ts);
this page is a readable copy of it plus the reasoning.

"Agent" here means a module with one responsibility and a fixed set of permissions. Agents
are functions in the same process, not separate services. They never call each other and
never touch storage: the orchestrator picks an agent, the agent asks the Tool Registry for a
tool, and the registry refuses anything outside the agent's allow-list.

## The agents

| Agent | Responsibility | Model use | May change records | Time limit |
|---|---|---|---|---|
| Intent | Classifies the message, extracts entities, says whether an action was explicitly requested | Fast model; one escalation to the advanced model when unsure about a record change; deterministic grammar when no model answers | No | 12 s |
| Conversation | Natural, context-aware conversation. May offer to act; cannot act | By complexity level: fast, default, or advanced-reasoning model | No | 30 s |
| Reminder | Create, list, update, delete reminders and their notification offsets | None | Yes | 15 s |
| Event | Create, list, update, delete events and their advance notices | None | Yes | 15 s |
| Planning | Build, show, explain and edit a day plan | Advanced model only to propose a task breakdown for complex or study-derived plans; placement is deterministic | Yes | 90 s |
| Study Tracking | Read and analyse recorded subjects, confidence levels, exam dates | None | No (read-only) | 15 s |
| Vault | Save, search, update, delete what the student explicitly asked Xena to keep | None | Yes | 15 s |
| Memory | Rolling summary and learned preferences, after the reply was sent | Fast model, in the background | No | 30 s |
| Response | Phrase the reply from verified results | None for simple results in English or French; fast model for synthesis or other languages | No | 12 s |

### Tool allow-lists

| Agent | Tools |
|---|---|
| Reminder | `create_reminder`, `get_reminder`, `list_reminders`, `update_reminder`, `delete_reminder`, `list_events` |
| Event | `create_event`, `get_event`, `list_events`, `update_event`, `delete_event` |
| Planning | `generate_study_plan`, `get_study_plan`, `update_study_plan`, `list_events`, `get_study_tracking_data`, `get_student_profile` |
| Study Tracking | `get_study_tracking_data`, `get_student_profile` |
| Vault | `save_vault_memory`, `search_vault_memory`, `update_vault_memory`, `delete_vault_memory` |
| Memory | `get_conversation_context`, `update_conversation_summary` |
| Intent, Conversation, Response | none |

The Reminder agent can read events (to warn about a clash) but cannot write them. The Event
agent has no reminder tool at all: an event can never become a reminder record. The Vault
agent is the only one that can write to the Vault, and it is never invoked without an
authorized `vault_*` operation — so nothing said in conversation ends up there on its own.

## The contract every action agent works under

**Input** (`AgentInput`, [`backend/agents/shared.ts`](../backend/agents/shared.ts)): the
student's message, the authorized operation (intent and validated entities), the turn
context (timezone, local date and time, conversation state), the pending request the turn
continues if any, and a tool handle restricted to the agent's allow-list. Action agents do
not receive the raw conversation history.

**Output** (`AgentResult`): one of six outcomes, the tool results behind it, a summary built
only from those results, and — when the agent has to ask — the question together with the
pending request that stores everything already known.

| Outcome | Meaning |
|---|---|
| `completed` | A tool ran and the store confirmed the write. |
| `needs_clarification` | A required detail is missing; the question is stored as a pending request. |
| `offered` | Nothing ran; Xena asks whether the student wants it (set by the orchestrator when the policy blocks an operation). |
| `not_found` | The record the student referred to does not exist for them. |
| `failed` | A tool failed. Nothing is claimed. |
| `answered` | A read-only result. |

**Validation** ([`backend/orchestration/AgentContracts.ts`](../backend/orchestration/AgentContracts.ts)).
Before a result is used the orchestrator checks:

- its shape matches the schema;
- it comes from the agent that was invoked, for the operation that was authorized;
- every tool it reports is on that agent's allow-list;
- `completed` has a successful write behind it;
- a question carries a pending request.

A result that fails is replaced by a `failed` outcome and the student is told the operation
did not go through. Model output is treated the same way: the Intent agent's classification
is schema-validated and its dates and times are re-resolved by code; a Planning proposal is
validated and may not drop a task the student listed.

## Rules the action agents share

- **One question at a time.** What, then when, then the exact time. Everything already said
  stays in the pending request and is never asked for again.
- **Never guess between records.** Several candidates means a numbered list and a question.
  The answer can be a position ("the second one", "le deuxième") or a few words of the title
  ("the mathematics one").
- **Confirm before deleting an inferred target.** "Delete my reminder" right after creating
  one means that one — and Xena still asks first. A named target ("delete my fees reminder")
  is deleted directly.
- **Refuse placeholders.** "My event", "Friday", "something" are not names or content; the
  agent asks instead of storing them.
- **Say what happened.** The summary states the title, date and time the store returned, not
  what was requested.

## How agents cooperate

Agents do not talk to each other. Cooperation happens in three ways.

**Several operations in one message.** The Intent agent can return up to three additional
operations. The orchestrator authorizes each one separately and runs the agents in order.
"Register Majestical Night on Sunday at 3 PM and save in my vault that the tickets are in my
desk drawer" runs the Event agent, then the Vault agent. If one was only mentioned, it is
offered while the other is carried out. The Response agent then phrases one reply covering
every result, including the ones that did not succeed.

**Shared read tools.** The Planning agent reads the calendar (`list_events`) and the Study
Tracking record (`get_study_tracking_data`) through its own allow-list. "Plan my revision
for tomorrow" with no tasks listed builds the plan from the student's recorded subjects,
giving more time to lower confidence, and keeps existing events free.

**Conversation state.** What one agent did is visible to the next turn through the state:
the last record handled ("move it to 7"), the open question, the topic threads. A plan
stores its own reasons, so "why that order?" is answered from the plan instead of generating
a new one.

## The two agents that talk

**Conversation agent.** Receives the short-term window, the rolling summary, the active and
suspended topics, the focus entities, the student's relevant records and any retrieved
earlier statements. Records and retrieved text are passed inside delimited blocks marked as
data. It has no tools. If its reply contains an offer ("Do you want me to set a reminder for
that?"), the orchestrator remembers the offer for the next message only.

**Response agent.** Receives the verified results and nothing else from the store. For a
single simple result in English or French it sends the agent's own summary without calling a
model. A model is used when there are several results, when the result needs synthesis
(study analysis), or when the language has no templates — and its output is replaced by the
verified summary if it claims something that did not happen, if no model answers, or if the
turn has already used most of its latency budget.

## Adding an agent

1. Declare it in `AgentRegistry.ts`: responsibility, model tasks, tool allow-list,
   `canMutate`, time limit, constraints.
2. Add its intents to `INTENT_NAMES` and `INTENT_TO_AGENT` in
   [`backend/orchestration/types.ts`](../backend/orchestration/types.ts); add the ones that
   write to `MUTATING_INTENTS` so they pass the authorization policy.
3. Implement `handle(input: AgentInput): Promise<AgentResult>`.
4. Register its tools in [`backend/tools/index.ts`](../backend/tools/index.ts), each with an
   input schema, an output schema and a `kind` (`read` or `write`).
5. Add scenarios to the benchmark, including at least one where the operation is mentioned
   but not requested.
