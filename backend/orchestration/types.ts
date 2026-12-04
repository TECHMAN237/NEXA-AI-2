import { z } from 'zod';

/**
 * Shared contracts of the Xena Intelligent Orchestration Engine.
 */

export const INTENT_NAMES = [
  'conversation',
  'general_question',
  'create_reminder',
  'update_reminder',
  'delete_reminder',
  'list_reminders',
  'create_event',
  'update_event',
  'delete_event',
  'list_events',
  'generate_plan',
  'update_plan',
  'retrieve_plan',
  'study_tracking_query',
  'vault_save',
  'vault_retrieve',
  'vault_update',
  'vault_delete',
  'clarification_required'
] as const;

export type IntentName = typeof INTENT_NAMES[number];

/** Intents that create, change or delete a record. These always pass the authorization gate. */
export const MUTATING_INTENTS: ReadonlySet<IntentName> = new Set<IntentName>([
  'create_reminder', 'update_reminder', 'delete_reminder',
  'create_event', 'update_event', 'delete_event',
  'generate_plan', 'update_plan',
  'vault_save', 'vault_update', 'vault_delete'
]);

/** Intents that only read the student's own records. */
export const READ_INTENTS: ReadonlySet<IntentName> = new Set<IntentName>([
  'list_reminders', 'list_events', 'retrieve_plan', 'study_tracking_query', 'vault_retrieve'
]);

export type AgentName =
  | 'conversation'
  | 'intent'
  | 'reminder'
  | 'planning'
  | 'study_tracking'
  | 'event'
  | 'vault'
  | 'memory'
  | 'response';

export const INTENT_TO_AGENT: Record<IntentName, AgentName> = {
  conversation: 'conversation',
  general_question: 'conversation',
  clarification_required: 'conversation',
  create_reminder: 'reminder',
  update_reminder: 'reminder',
  delete_reminder: 'reminder',
  list_reminders: 'reminder',
  create_event: 'event',
  update_event: 'event',
  delete_event: 'event',
  list_events: 'event',
  generate_plan: 'planning',
  update_plan: 'planning',
  retrieve_plan: 'planning',
  study_tracking_query: 'study_tracking',
  vault_save: 'vault',
  vault_retrieve: 'vault',
  vault_update: 'vault',
  vault_delete: 'vault'
};

// ---------------------------------------------------------------------------------------
// Structured model output (Intent Detection Agent)
//
// Every field is REQUIRED and "absent" is expressed as an empty string / empty array /
// "none". This keeps the JSON Schema inside the subset every provider's structured-output
// mode supports (no optional-parameter or union-type limits to trip over).
// ---------------------------------------------------------------------------------------

const PlanTaskSchema = z.object({
  title: z.string().describe('Short task name, e.g. "Study mathematics".'),
  duration_minutes: z.number().describe('Duration in minutes. 0 when the student did not give one.'),
  fixed_start_time: z.string().describe('24h HH:MM when the task must start at a set time, else "".'),
  deadline_time: z.string().describe('24h HH:MM the task must be finished by, else "".'),
  priority: z.enum(['low', 'medium', 'high', 'unspecified'])
});

export const IntentEntitiesSchema = z.object({
  title: z.string().describe('Concise name of the reminder task / event / Vault note. Never the whole sentence. "" if not given.'),
  date: z.string().describe('Resolved calendar date YYYY-MM-DD, or "" if the student gave none.'),
  date_expression: z.string().describe('The student\'s own date words, verbatim (e.g. "tomorrow", "next Friday", "December 6"). "" if none.'),
  time: z.string().describe('24-hour HH:MM, or "" if the student gave no time or it is ambiguous.'),
  time_expression: z.string().describe('The student\'s own time words, verbatim (e.g. "6 PM", "18h30"). "" if none.'),
  location: z.string(),
  description: z.string(),
  content: z.string().describe('For Vault: the exact information to store, in the student\'s words. Otherwise "".'),
  category: z.string(),
  repeat: z.enum(['none', 'daily', 'weekly', 'monthly', 'unspecified']),
  priority: z.enum(['low', 'medium', 'high', 'unspecified']),
  notification_offsets_minutes: z.array(z.number()).describe('Only when the student asks to be notified ahead of time: minutes before the item (0 = at the time). Else [].'),
  target_reference: z.enum(['none', 'last', 'named']).describe('For update/delete: "last" = the item just discussed ("that", "it"); "named" = identified by target_title; else "none".'),
  target_title: z.string().describe('For update/delete/retrieve: words identifying the existing record (e.g. "mathematics"). "" if none.'),
  target_date: z.string().describe('For update/delete: the CURRENT date (YYYY-MM-DD) of the existing record, when the student used it to say which one ("my reminder for tomorrow"). Else "".'),
  new_title: z.string().describe('For a rename: the new name. Else "".'),
  query: z.string().describe('For retrieval intents: what the student wants to find. Else "".'),
  tasks: z.array(PlanTaskSchema).describe('For generate_plan: every task the student listed. Else [].'),
  available_from: z.string().describe('For generate_plan: start of available time, 24h HH:MM, else "".'),
  available_until: z.string().describe('For generate_plan: end of available time, 24h HH:MM, else "".')
});

export const IntentClassificationSchema = z.object({
  intent: z.enum(INTENT_NAMES),
  confidence: z.number().describe('0.0 to 1.0.'),
  explicit_action_requested: z.boolean().describe('True ONLY if the student directly asked Xena to perform this operation.'),
  requires_clarification: z.boolean(),
  clarification_question: z.string().describe('One short question in the student\'s language when clarification is needed, else "".'),
  continues_pending_request: z.boolean().describe('True if this message answers the pending question shown in CONVERSATION STATE.'),
  language: z.string().describe('ISO 639-1 code of the student\'s message, e.g. "en", "fr".'),
  complexity: z.enum(['simple', 'moderate', 'complex']),
  entities: IntentEntitiesSchema,
  additional_actions: z.array(z.object({
    intent: z.enum(INTENT_NAMES),
    explicit_action_requested: z.boolean(),
    entities: IntentEntitiesSchema
  })).describe('Further independent operations requested in the same message (max 3). Usually [].'),
  topic: z.string().describe('2-5 words naming what the conversation is about right now, e.g. "exam preparation". "" for small talk.'),
  topic_shift: z.enum(['continue', 'new', 'return']).describe('"continue" = same topic as before; "new" = the student changed subject; "return" = the student goes back to an earlier topic.'),
  salient_entities: z.array(z.string()).describe('Up to 5 specific things the discussion now revolves around (a subject code, an event name, a person). Usually short. [] if none.'),
  reasoning_summary: z.string().describe('One sentence. No private data.')
});

export type RawIntentClassification = z.infer<typeof IntentClassificationSchema>;
export type RawIntentEntities = z.infer<typeof IntentEntitiesSchema>;

// ---------------------------------------------------------------------------------------
// Normalised, validated view used by the orchestrator and agents
// ---------------------------------------------------------------------------------------

export interface PlanTaskEntity {
  title: string;
  durationMinutes?: number;
  fixedStartTime?: string;
  deadlineTime?: string;
  priority?: 'low' | 'medium' | 'high';
}

export interface IntentEntities {
  title?: string;
  date?: string;
  dateExpression?: string;
  /**
   * A date the student wrote that is not a real calendar date ("February 30th"). When set
   * (and `date` is not), Xena asks which day is meant instead of assuming one.
   */
  unresolvedDate?: string;
  time?: string;
  timeExpression?: string;
  /** Set when the student gave an hour without AM/PM that cannot be resolved ("at 3"). */
  ambiguousHour?: number;
  /** A part of the day given without a clock time ("tomorrow morning"). Settles a later "at 9". */
  dayPart?: 'morning' | 'afternoon' | 'evening' | 'night';
  location?: string;
  description?: string;
  content?: string;
  category?: string;
  repeat?: 'none' | 'daily' | 'weekly' | 'monthly';
  priority?: 'low' | 'medium' | 'high';
  notificationOffsetsMinutes?: number[];
  targetReference?: 'last' | 'named';
  targetTitle?: string;
  /** Current date of the record being updated/deleted, when used as a selector. */
  targetDate?: string;
  newTitle?: string;
  query?: string;
  tasks?: PlanTaskEntity[];
  availableFrom?: string;
  availableUntil?: string;
}

export interface ActionRequest {
  intent: IntentName;
  explicit: boolean;
  entities: IntentEntities;
}

export interface IntentResult {
  intent: IntentName;
  confidence: number;
  explicitActionRequested: boolean;
  requiresClarification: boolean;
  clarificationQuestion?: string;
  continuesPending: boolean;
  language: string;
  complexity: 'simple' | 'moderate' | 'complex';
  entities: IntentEntities;
  additionalActions: ActionRequest[];
  reasoningSummary: string;
  source: 'model' | 'heuristic' | 'state' | 'fast_path';
  /** Short label of the current discussion topic, when one could be determined. */
  topic?: string;
  topicShift?: 'continue' | 'new' | 'return';
  salientEntities?: string[];
}

// ---------------------------------------------------------------------------------------
// Conversation state
// ---------------------------------------------------------------------------------------

export type RecordKind = 'reminder' | 'event' | 'plan' | 'vault';

export interface PendingAction {
  /**
   * clarification: the student asked for an action but a required detail is missing.
   * offer:         Xena proposed an action the student did not explicitly request; it runs
   *                only if the student says yes.
   * confirmation:  a destructive action on an inferred target awaits an explicit yes.
   */
  kind: 'clarification' | 'offer' | 'confirmation';
  intent: IntentName;
  entities: IntentEntities;
  missing: string[];
  question: string;
  targetId?: string;
  /** Candidate records offered to the student when the target was ambiguous. */
  options?: Array<{ id: string; label: string }>;
  createdAt: string;
  expiresAt: string;
}

/**
 * One thread of discussion inside a conversation ("exam preparation", "RAM vs ROM").
 * A conversation can hold several: the student may digress and come back. A suspended
 * thread keeps its unanswered question and a few notes so it can be resumed exactly.
 */
export interface TopicThread {
  id: string;
  label: string;
  status: 'active' | 'suspended';
  startedTurn: number;
  lastTurn: number;
  /** The clarification that was open on this topic when the student moved away from it. */
  pending?: PendingAction | null;
  /** Short verbatim statements by the student on this topic (most recent last). */
  notes: string[];
}

/** Something the conversation is currently about (a subject code, a named record, a date…). */
export interface FocusEntity {
  value: string;
  kind: 'subject' | 'record' | 'date' | 'thing';
  turn: number;
}

/**
 * A question Xena itself asked in conversation (not through a pending action). When it was
 * an offer to do something, the student's next message is read in that light.
 */
export interface OpenQuestion {
  type: 'offer' | 'question';
  text: string;
  turn: number;
}

export interface ConversationState {
  conversation_id: string;
  user_id: string;
  pending: PendingAction | null;
  /** The record of each kind this conversation last handled; `turn` = the turn it was handled in. */
  last_refs: Partial<Record<RecordKind, { id: string; at: string; turn?: number }>>;
  last_kind?: RecordKind;
  language?: string;
  turn_count: number;
  updated_at: string;
  /** Discussion threads, most recently used last. Optional for rows written before this existed. */
  topics?: TopicThread[];
  /** Entities the discussion currently revolves around, most recent last. */
  focus?: FocusEntity[];
  open_question?: OpenQuestion | null;
}

// ---------------------------------------------------------------------------------------
// Tool + agent results
// ---------------------------------------------------------------------------------------

export type ToolErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'not_authorized'
  | 'permission_denied'
  | 'conflict'
  | 'duplicate'
  | 'internal_error';

export interface ToolResult<T = any> {
  ok: boolean;
  tool: string;
  data?: T;
  error?: { code: ToolErrorCode; message: string };
  /** True when an identical record already existed and nothing new was written. */
  duplicate?: boolean;
  /** Id of the record this call created / changed / removed. */
  recordId?: string;
  recordKind?: RecordKind;
}

export type AgentOutcome =
  | 'completed'              // tool(s) ran and the backend confirmed
  | 'needs_clarification'    // a required detail is missing; question stored as pending
  | 'offered'                // nothing executed; Xena asks whether the student wants it
  | 'not_found'
  | 'failed'
  | 'answered';              // read-only / conversational result

export interface AgentResult {
  agent: AgentName;
  intent: IntentName;
  outcome: AgentOutcome;
  /** Verified tool results. The Response Agent may only assert what is in here. */
  toolResults: ToolResult[];
  /** Deterministic, always-truthful text for this result (used directly or as model grounding). */
  summary: string;
  question?: string;
  pending?: PendingAction | null;
  /** Legacy-shaped payload for existing API consumers (voice pipeline, activity UI). */
  legacy?: LegacyActionResult;
  /** Optional structured facts for the Response Agent (never free-form model text). */
  facts?: Record<string, unknown>;
  /**
   * True when the verified facts answer a question better than the fixed summary does
   * (analysis, long lists, plan explanations): the Response Agent may phrase them with a model.
   */
  synthesize?: boolean;
}

export interface LegacyActionResult {
  intent: string;
  targetModule: string;
  action: 'CREATE' | 'READ' | 'UPDATE' | 'DELETE' | 'SEARCH' | 'NO_OP';
  success: boolean;
  data?: any;
  error?: string;
  summary: string;
}

export interface TurnInput {
  userId: string;
  text: string;
  channel: 'chat' | 'voice';
  /** IANA zone or UTC offset reported by the client for this request, if any. */
  clientTimezone?: string;
  /**
   * Client-generated id for this user turn. A retry of the same turn (e.g. the chat UI
   * falling back from the streaming endpoint to the plain one) carries the same id and is
   * answered from the first execution instead of running twice.
   */
  clientTurnId?: string;
  /** Token streaming sink (chat streaming endpoint). */
  onChunk?: (chunk: string) => void;
  /** When false the orchestrator decides and acts but leaves reply generation to the caller. */
  generateReply?: boolean;
  signal?: AbortSignal;
  messageType?: 'text' | 'voice' | 'system';
}

export interface TurnResult {
  requestId: string;
  conversationId: string;
  userMessage: any;
  assistantMessage: any | null;
  replyText: string;
  intent: IntentResult;
  agent: AgentName;
  agentResults: AgentResult[];
  legacyIntent: Record<string, unknown>;
  legacyActionResults: LegacyActionResult[];
  status: 'ok' | 'degraded' | 'error';
  deduplicated?: boolean;
}
