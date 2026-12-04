# Data store

This document describes where Xena keeps its data and what that data looks like: the storage
mechanism, every collection with its fields and the code that writes it, how one student's
data is kept apart from another's, how the collections added by the orchestration layer fit
in without a migration, and what a move to a real database would require. It describes the
code as it is today.

## What it is, and what it is not

- The store is **one JSON file**, `db.json`, read and written by
  [`backend/server/db.ts`](../backend/server/db.ts).
- It is **not Supabase and not Postgres**. There is no SQL, no migration tool and **no Row
  Level Security**.
- Separation between students is enforced **in application code only** (see "Users and
  isolation").
- Operational logs are not in `db.json`. They are append-only files under `<data dir>/logs`
  ([`backend/observability/logStore.ts`](../backend/observability/logStore.ts)).

The directory is `XENA_DATA_DIR` when that variable is set, otherwise `data/` under the
process working directory. The location therefore depends on where the server is started
from.

## How the file is read and written

| Mechanism | Behaviour |
|---|---|
| Startup (`initDb`) | Creates the directory. If `db.json` is missing, writes built-in seed data (a demo user `user-1` with sample records). Otherwise parses the file, fills any missing top-level key from the seed (`{...DEFAULT_DB, ...current}`), repairs missing or duplicate `id` values in ten collections, and writes the file back. A file that cannot be parsed at startup is **replaced by the seed data**. |
| Read (`getDb`) | Returns a deep copy of the whole store. The parsed file is cached and reused while the file's modification time and size are unchanged. If a read fails at runtime, the seed data is returned. |
| Write (`writeDb`) | Rewrites the whole file: written to `db.json.<pid>.tmp`, then renamed over `db.json`. If the rename fails, the file is written directly. |
| `transact(fn)` | Reads the store, lets `fn` mutate it, writes it once. It is a read-modify-write helper, not a transaction: there is no rollback. |
| `batch(fn)` | Runs a synchronous section in which writes stay in memory and reads see them; the file is written once when the outermost batch ends. If `fn` throws, what it wrote before throwing is still persisted. Only the synchronous part of an async `fn` is batched. The Tool Registry wraps every tool call in a batch. |
| `dbEvents` | An `EventEmitter` fired after a reminder or event write is persisted: `reminder:changed`, `reminder:deleted`, `event:changed`, `event:deleted`. The notification scheduler subscribes to it. |

There is no file locking. The design assumes a single backend process writing the file.

## Users and isolation

The HTTP layer has **one implicit user for the whole process**.
[`backend/server.ts`](../backend/server.ts) declares a module-level variable:

```ts
let currentUserId = "user-1";
```

- `POST /api/auth/login` takes an `email`, finds or creates that user, and assigns its id to
  `currentUserId`. No password or token is checked.
- `POST /api/auth/logout` sets it to an empty string; data routes then answer 401.
- No cookie, header or token identifies the caller. Whoever logged in last is the current
  user for every client of that process, and a restart resets it to `user-1`.

Below the HTTP layer, user ids are explicit:

- `dbService` functions take a `userId` and filter rows by `user_id`.
- The orchestrator, agents and tools receive the user id as a parameter. The Tool Registry
  ([`backend/tools/ToolRegistry.ts`](../backend/tools/ToolRegistry.ts)) refuses a call whose
  user does not exist, and tool handlers scope reads and writes to `ctx.userId`.
- State and summary rows are looked up by conversation id **and** user id.

Places where the filter is weaker, as found in the code:

- `messages` rows have no `user_id`. `getMessagesForUser` checks that the conversation
  belongs to the user; `getMessages`, `createMessage` and `clearMessages` take only a
  conversation id.

One gap of this kind was found and closed during the audit: `getNotificationHistory(userId)`
used to ignore its argument and return every user's rows. It now filters by `user_id`.

## Original collections

All ids are strings such as `rem-<timestamp>-<random>`. Dates are `YYYY-MM-DD`, times are
`HH:MM`, timestamps are ISO strings. Types are in
[`backend/types/index.ts`](../backend/types/index.ts). A `?` marks an optional field.

| Collection | Fields | Written by |
|---|---|---|
| `users` | `id`, `email`, `password?`, `full_name`, `created_at` | `createUser` (login route). `password` is never set by current code. |
| `profiles` | `id`, `user_id`, `email`, `full_name`, `avatar_url?`, `premium`, `language`, `theme`, `notifications_enabled`, `connected_apps[]`, `academic_level?`, `institution?`, `field_of_study?`, `bio?`, `timezone?`, `created_at` | `createUser`, `getProfile` (creates a default row if none), `updateProfile` (`PUT /api/profile` merges the request body). The context manager also stores `detected_timezone`, which is not in the `Profile` type. |
| `conversations` | `id`, `user_id`, `title`, `created_at`, `updated_at` | `getOrCreateConversation`, `createNewConversation` |
| `messages` | `id`, `conversation_id`, `sender` (`user`, `assistant`), `text`, `type` (`text`, `voice`, `system`), `created_at` | `createMessage` (orchestrator and chat routes), `clearMessages` |
| `reminders` | `id`, `user_id`, `title`, `description?`, `date`, `time`, `repeat` (`none`, `daily`, `weekly`, `monthly`), `priority`, `voice_notification`, `active`, `category?`, `status?` (`draft`, `scheduled`, `triggered`, `completed`, `cancelled`, `archived`), `selected_actions?`, `sound_enabled?`, `sound_name?`, `voice_speed?`, `voice_name?`, `source_id?`, `scheduled_at?`, `completed?`, `notification_offsets_minutes?`, `recurrence_spawned?`, `created_at`, `updated_at?` | Reminder routes, reminder tools, the notification worker (sets `status: 'triggered'`), the scheduler (next occurrence of a recurring reminder) |
| `tasks` | `id`, `user_id`, `title`, `date`, `time`, `duration_hours`, `priority`, `status` (`pending`, `in_progress`, `completed`), `reminder_enabled?`, `completed?`, `created_at` | Task routes |
| `plans` | `id`, `user_id`, `date`, `timeline[]` (`id`, `time`, `title`, `duration`, `color?`, `description?`, `priority?`, `reminder_enabled?`), `suggestions`, `created_at` | Plan routes, planning tools |
| `exams` | `id`, `user_id`, `course`, `exam_date`, `difficulty`, `study_hours_per_day`, `preferred_study_time`, `available_days[]`, `remaining_chapters`, `progress`, `auto_reminders?`, `reminder_intervals?`, `study_plan?`, `exam_reminders?`, `created_at` | Exam routes; `saveStudyTracking` also creates or updates one row per subject |
| `study_sessions` | `id`, `user_id`, `exam_id`, `title`, `date`, `time`, `duration_minutes`, `status` (`scheduled`, `completed`), `created_at` | Study session routes; `deleteExam` removes the sessions of that exam |
| `events` | `id`, `user_id`, `title`, `date`, `time`, `location`, `description`, `reminder_time`, `participants[]`, `advance_notification_offsets_minutes?`, `created_at`, `updated_at?` | Event routes, event tools |
| `memories` | `id`, `user_id`, `text`, `category`, `subject?`, `predicate?`, `object?`, `tags?`, `created_at` | Memory routes; the Memory agent (learned preferences) |
| `memory_vault` | `id`, `user_id`, `title`, `content`, `category?`, `tags?`, `created_at`, `updated_at?` | Vault routes, vault tools |
| `notifications` | `id`, `user_id`, `title`, `text`, `date`, `read`, `created_at` | `createNotification` (notification worker), notification routes |
| `notification_history` | `id`, `user_id`, `type`, `title`, `description`, `source_id?`, `status`, `metadata`, `created_at` (untyped) | `createNotificationHistory`: worker, vault routes, activity routes |
| `smart_actions` | untyped; rows created by `ActionRepositoryImpl` have `id`, `user_id`, `type`, `app`, `document`, `enabled`, `created_at` | Smart action routes |
| `study_tracking` | `id` (`study-tracking-<userId>`), `user_id`, `normal_exam_date`, `continuous_assessment_date`, `subjects[]` (`id`, `name`, `level`, `difficulty?`, `priority?`, `exam_date?`), `hours_per_day`, `preferred_start_time`, `preferred_end_time`, `available_days[]`, `study_plan?`, `created_at`, `updated_at` | `getStudyTracking` (creates an empty row), `saveStudyTracking` |

The legacy chat pipeline (`XENA_ORCHESTRATOR=off`) writes to the same collections through
`dbService`. It was not traced for this document.

## Additive collections

These five keys are optional in the `Schema` interface. They were added for the
orchestration layer.

### `conversation_states`

One row per (`conversation_id`, `user_id`). Type `ConversationState` in
[`backend/orchestration/types.ts`](../backend/orchestration/types.ts). Written by
[`backend/memory/ConversationStateStore.ts`](../backend/memory/ConversationStateStore.ts)
(`save`, `clear`, `clearPendingForUser`), called by the orchestrator and by the
`/api/chat/clear` and `/api/chat/new` routes.

| Field | Content |
|---|---|
| `conversation_id`, `user_id` | Row key |
| `pending` | `PendingAction` or `null`: the question Xena is waiting on |
| `last_refs` | Last record handled per kind (`reminder`, `event`, `plan`, `vault`): `{ id, at, turn? }` |
| `last_kind?` | Kind of the most recently handled record |
| `language?`, `turn_count`, `updated_at` | Bookkeeping |
| `topics?` | `TopicThread[]`: `id`, `label`, `status` (`active`, `suspended`), `startedTurn`, `lastTurn`, `pending?`, `notes[]` |
| `focus?` | `FocusEntity[]`: `value`, `kind` (`subject`, `record`, `date`, `thing`), `turn` |
| `open_question?` | `{ type: 'offer' or 'question', text, turn }` or `null` |

`PendingAction`: `kind` (`clarification`, `offer`, `confirmation`), `intent`, `entities`,
`missing[]`, `question`, `targetId?`, `options?` (`{ id, label }[]`), `createdAt`,
`expiresAt`. The lifetime is `XENA_PENDING_ACTION_TTL_MINUTES` (default 15); an expired
pending action is dropped when the row is read.

### `conversation_summaries`

One row per (`conversation_id`, `user_id`). Type `ConversationSummaryRecord` in
[`backend/memory/ConversationSummary.ts`](../backend/memory/ConversationSummary.ts). Written
by `SummaryManager.refresh` in the background and by the `update_conversation_summary` tool;
deleted when the conversation is cleared.

Fields: `conversation_id`, `user_id`, `summary`, `covered_message_count` (messages from the
start of the conversation folded into the summary), `covered_until_message_id?`, `source`
(`model` or `extractive`), `updated_at`.

### `scheduled_notifications`

One row per (reminder or event, offset, instant). Type `ScheduledNotification` in
[`backend/services/NotificationScheduler.ts`](../backend/services/NotificationScheduler.ts).
Rows are created and cancelled by the scheduler (`syncReminder`, `syncEvent`,
`cancelForSource`, `acknowledge`) and moved through their states by
[`backend/jobs/NotificationWorker.ts`](../backend/jobs/NotificationWorker.ts).

| Field | Content |
|---|---|
| `id` | `sn-<timestamp>-<hex>` |
| `user_id`, `source_type` (`reminder`, `event`), `source_id` | Owner and source record |
| `offset_minutes` | Minutes before the item (0 = at the time); at most eight offsets per record |
| `fire_at`, `timezone` | Due instant (ISO, UTC) and the zone used to compute it |
| `title`, `body` | Notification text |
| `status` | `pending`, `delivering`, `delivered`, `failed`, `cancelled`, `missed` |
| `attempts`, `next_attempt_at?`, `lease_until?`, `last_error?` | Delivery bookkeeping |
| `dedupe_key` | `<source_type>:<source_id>:<offset_minutes>:<fire_at>` |
| `delivered_via?` | `client`, `in_app` or `none` |
| `delivered_at?`, `acknowledged_at?`, `cancelled_reason?`, `created_at` | Timestamps and reason |

The dedupe key is checked in code when the schedule is reconciled: a record, offset and
instant map to at most one row, and a delivered, failed or missed row is never re-created.
Nothing in the store itself enforces uniqueness.

### `notification_delivery_logs`

One row per delivery attempt, written by the worker's `log()`. Fields: `id`
(`ndl-<timestamp>-<hex>`), `notification_id`, `user_ref` (a salted hash, not the user id),
`source_type`, `offset_minutes`, `attempt`, `status` (`delivered`, `retry_scheduled`,
`failed`, `missed`), `channel`, `error?`, `lateness_ms`, `at`. Only the latest 2000 rows are
kept.

### `user_sessions`

Declared in the `Schema` interface. No code reads or writes it.

## Migration story

There is no migration step, and none is needed:

- The five new keys are optional. Every reader uses `|| []`, and every writer creates the
  array on first write (`if (!db.x) db.x = []`). They are not part of the seed data.
- An older `db.json` therefore loads unchanged; the new keys appear when first used.
- New fields on existing records are optional too: `notification_offsets_minutes` and
  `recurrence_spawned` on reminders, `advance_notification_offsets_minutes` on events,
  `detected_timezone` on profiles, and `topics`, `focus`, `open_question` on state rows.
- Rolling back needs no data change. The store is read and written as one object, so keys a
  code path does not use are carried along untouched. With `XENA_ORCHESTRATOR=off` and
  `XENA_NOTIFICATION_ENGINE=legacy` (see [deployment](deployment.md)) the legacy paths do
  not use the new collections.
- `reconcileAll()` rebuilds `scheduled_notifications` from the reminders and events
  themselves at worker start and every five minutes, so records created before the engine
  existed get their rows.

## Moving to a real database

**Recommendation only. None of this is implemented.**

- One table per collection, each with a `user_id` column and an index on it. `messages`
  needs a `user_id` column or a policy that joins through `conversations`.
- Row Level Security on every table, restricting rows to the authenticated user. This
  requires real authentication first: the global `currentUserId` has to be replaced by a
  per-request identity.
- A unique index on `scheduled_notifications.dedupe_key`, and an index on
  (`status`, `fire_at`) for the worker's polling query.
- A unique constraint on (`conversation_id`, `user_id`) for `conversation_states` and
  `conversation_summaries`.
- JSON columns for nested values (`pending`, `last_refs`, `topics`, `focus`, plan
  `timeline`, study `subjects`, history `metadata`).
- `transact` and `batch` become database transactions; the worker's claim step becomes an
  atomic update so several instances can run safely.
- `dbEvents` must keep firing after a committed write, or be replaced by database triggers,
  because the notification schedule depends on it.
- An import script that loads an existing `db.json` into the tables.
