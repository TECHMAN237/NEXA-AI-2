# Conversation flow

What happens to one message, step by step, and how a conversation holds together across
several messages. The code is in
[`backend/orchestration/CentralOrchestrator.ts`](../backend/orchestration/CentralOrchestrator.ts)
(`runTurn`); each step below names the function or module that does it.

## One turn

```
message
  │
  ├─ 0  de-duplication        same clientTurnId → answer from the first run
  ├─ 1  input processing      voice transcript clean-up
  ├─ 2  context               timezone, local time, state, window, summary
  │     store the message
  ├─ 3  fast paths            a. question about Xena itself   → fixed answer
  │                           b. "no" to a pending question   → nothing changes
  │                           c. "yes" to an offer/confirm    → run what was offered
  ├─ 4  intent                triage → model → deterministic fallback
  │     + pending             continue / supersede / lapse
  ├─ 5  topics                continue / new topic / return to an earlier one
  ├─ 6  complexity            level 0-4 → model tier
  ├─ 7  for each operation    authorize → agent → tools → validate result
  ├─ 8  state                 pending question, last record, focus
  ├─ 9  reply                 verified template / model phrasing / conversation
  └─ 10 persist, trace        reply + state in one write; memory work in background
```

### 0. De-duplication

The chat UI sends a `clientTurnId` with every message. If the streaming request fails and the
UI falls back to the plain endpoint, the retry carries the same id and is answered from the
first execution. Turns from one student are also serialised by a per-user lock, so two
requests cannot interleave on the same conversation.

### 1-2. Input and context

A voice transcript is normalised. The student's timezone comes from the client when
provided, else from their profile, else from `XENA_DEFAULT_TIMEZONE`; "tomorrow at 6" is
resolved in that zone. The context package ([`buildTurnContext`](../backend/memory/ContextManager.ts))
holds the conversation state, the short-term window and the rolling summary. The message is
stored before anything else, so it is not lost if the turn fails.

### 3. Fast paths

Three situations need no classification:

- A question about Xena itself ("Who are you?") gets the fixed identity answer, with no
  model call — unless the message is recognisably about the student's own records.
- A plain "no" while a question is pending closes it: "No problem — I've left everything as
  it is."
- A plain "yes" to an offer or a confirmation runs exactly what was offered.

### 4. Intent

[`IntentAgent.classify`](../backend/agents/IntentAgent.ts):

1. **Triage.** If nothing is pending, no offer is open, and the message contains no word
   that could concern a feature, it is conversation. No classification call is made.
2. **Model.** The fast model returns a classification in a fixed schema: intent,
   confidence, whether the student explicitly asked, entities, whether the message continues
   the pending question, language, topic. Dates and times the student wrote are re-resolved
   by code; a model's calendar arithmetic is not trusted, and a date that does not exist
   ("February 30th") is flagged rather than replaced.
3. **Escalation.** If the fast model is unsure about something that would change a record,
   the advanced model is asked once.
4. **Fallback.** If no model answers, deterministic grammar classifies. It recognises
   explicit commands in English and French, and several commands in one sentence.

Then the pending question, if any, is reconciled with the new message:

| The message… | Result |
|---|---|
| answers the question | Its details are merged into the pending request; the operation continues. |
| is "yes, but…" to an offer | The offer is accepted with the changes. |
| is a new request | The new request runs. An unfinished clarification is parked on its topic. |
| is a hesitation ("Hmm, let me think") or a side question | The question stays open. |
| is something else, and the pending item was an offer | The offer lapses. |

### 5-6. Topics and complexity

The topic tracker notes whether the message continues the topic, opens a new one, or
returns to an earlier one (see [memory](memory-system.md)). The complexity of the request is
rated from what can be observed — length, conditions, number of tasks, dependence on earlier
turns — and selects the model tier (see [model routing](model-routing.md)).

### 7. Operations

Each operation — the main one and up to three more found in the same message — goes through:

1. **Authorization** ([`ActionPolicy`](../backend/orchestration/ActionPolicy.ts)). Blocked
   operations become an offer or a confirmation question and nothing runs.
2. **The agent**, under its time limit, with a tool handle limited to its allow-list.
3. **Contract validation** of the agent's result.

### 8-9. State and reply

The state records the pending question (if the agent asked one), the record just handled,
and what the discussion is about. The reply is then produced one of three ways:

| Situation | Reply |
|---|---|
| Pure conversation | The Conversation agent, streamed when the client supports it. |
| An operation was mentioned but not requested | The Conversation agent answers naturally, then asks whether to do it. |
| One simple result, English or French | The agent's verified summary, with no model call. |
| Several results, analysis, or another language | The Response agent phrases the verified results. |

### 10. Persistence and background work

The reply and the conversation state are stored in one write. The trace of the turn is
recorded (stages, model and tool calls, the decision and its reason, time to first token).
The Memory agent then refreshes the summary and looks for a durable preference, off the
student's latency path.

## Across several messages

### A request built over several messages

```
Student  Can you remind me about something?
Xena     What should I remind you about?
Student  My project submission.
Xena     When should I remind you about "My project submission"?
Student  Tomorrow morning.
Xena     What time in the morning?
Student  At 9.
Xena     (reminder created: tomorrow, 09:00)
```

One question at a time. Each answer is merged into the pending request; "at 9" is read as
9 in the morning because "morning" was said two messages earlier. Nothing is created before
the title, the date and the time are all known.

### A mention, an offer, an answer

```
Student  I have an event on Friday.
Xena     (answers naturally) … Do you want me to add it to your events?
Student  Yes please
Xena     What is the event on Friday called?
Student  It's called Majestical Night
Xena     (event registered for Friday)
Student  At 8 PM
Xena     (the same event now has its time)
```

The first message authorizes nothing. "Yes please" does. The last message is nothing but a
time, said right after the event was registered, so it adjusts that event — the same words
several turns later would not.

### Corrections

- "Actually, make that Friday instead." after a reminder moves that reminder; after an
  event, that event.
- "Forget the previous time; use 7 PM instead." changes the existing record. No second one
  is created.
- A correction inside one sentence ("tomorrow… actually no, Friday at around 10") is
  resolved before parsing: one reminder, on Friday.
- A correction during clarification ("Actually make it Friday at 6 PM") replaces the pending
  detail and completes the request.

### Referring to a record

| The student says | Xena resolves it to |
|---|---|
| "my mathematics reminder" | The record whose title matches. A number in a name counts: "chapter 3" is not "chapter 5". |
| "it", "that", "my reminder" (right after handling one) | The record this conversation last handled. |
| "my reminder", with several candidates and no context | Nothing yet: a numbered list and "which one?". |
| "the second one", "le deuxième", "the mathematics one" | The option at that position, or the one whose title matches. |

Deleting an inferred target is confirmed first. Deleting a named one is not.

### Digressions and returns

```
Student  Remind me to study chemistry tomorrow.
Xena     What time tomorrow?
Student  Register an event called Tech Talk on Friday at 3 PM.
Xena     (event registered — the reminder question is parked)
Student  Okay, back to my reminder.
Xena     Sure, back to that. What time tomorrow?
Student  6 PM
Xena     (reminder created: chemistry, tomorrow 18:00)
```

A side question ("By the way, what is an isotope?") does not park anything: the question
stays open and the next "make it 6 PM" still answers it.

### When Xena cannot do something

| Situation | What the student hears |
|---|---|
| The record does not exist | "I couldn't find a reminder matching …" |
| A date that does not exist | "'February 30th' isn't a date on the calendar. Which day do you mean?" |
| A time already past today | "It's already past 5 PM today. Should I set it for tomorrow at 5 PM?" |
| The same record already exists | "… is already in your reminders. I didn't add it twice." |
| A tool failed | "I couldn't … " — and nothing is claimed. |
| Every model is unreachable | A short honest reply; explicit commands still work. |

## Channels

| Channel | Endpoint | Notes |
|---|---|---|
| Chat | `POST /api/chat`, `POST /api/chat/message` | One JSON reply. |
| Chat, streamed | `POST /api/chat/stream` | Server-sent events: `{chunk}` pieces, then `{done, fullText, message, intent, actionResults, requestId}`. |
| Voice, turn-based | `POST /api/chat/live` | Spoken style: plain sentences, no Markdown, no lists. |
| Voice, streamed | `POST /api/chat/live/stream` | The orchestrator decides and acts; a verified result is spoken from its summary, open conversation is streamed by the voice model. |

All of them send the client's timezone and a turn id (see `chatTurnHints` in
[`frontend/src/config/api.ts`](../frontend/src/config/api.ts)).
