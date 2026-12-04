import { dbService } from '../server/db.js';
import { getAIConfig } from '../providers/modelConfig.js';
import type { ConversationState, IntentEntities, IntentName, PendingAction, RecordKind } from '../orchestration/types.js';

/**
 * Short-term conversation state (memory layer 1).
 *
 * One row per conversation, persisted in the `conversation_states` collection so a pending
 * clarification or offer survives a server restart. Rows are keyed by conversation AND
 * owner: a state row is never returned to a different user.
 *
 * What lives here:  the pending question (if any), and which record was last touched so
 *                   "move it to 7 PM" / "actually, make that Friday" can be resolved.
 * What never lives here: reminders, events, plans or Vault content. Those are structured
 *                   records with their own collections and are always re-read from there.
 */

function emptyState(userId: string, conversationId: string): ConversationState {
  return {
    conversation_id: conversationId,
    user_id: userId,
    pending: null,
    last_refs: {},
    turn_count: 0,
    updated_at: new Date().toISOString()
  };
}

function isExpired(pending: PendingAction): boolean {
  return Date.now() > new Date(pending.expiresAt).getTime();
}

export const conversationStateStore = {
  get(userId: string, conversationId: string): ConversationState {
    const rows: ConversationState[] = dbService.getDb().conversation_states || [];
    const row = rows.find(r => r.conversation_id === conversationId && r.user_id === userId);
    if (!row) return emptyState(userId, conversationId);
    const state: ConversationState = { ...row, last_refs: { ...(row.last_refs || {}) } };
    if (state.pending && isExpired(state.pending)) state.pending = null;
    return state;
  },

  save(state: ConversationState): void {
    dbService.transact(db => {
      if (!db.conversation_states) db.conversation_states = [];
      const next = { ...state, updated_at: new Date().toISOString() };
      const idx = db.conversation_states.findIndex(
        (r: ConversationState) => r.conversation_id === state.conversation_id && r.user_id === state.user_id
      );
      if (idx >= 0) db.conversation_states[idx] = next;
      else db.conversation_states.push(next);
    });
  },

  clear(userId: string, conversationId: string): void {
    dbService.transact(db => {
      if (!db.conversation_states) return;
      db.conversation_states = db.conversation_states.filter(
        (r: ConversationState) => !(r.conversation_id === conversationId && r.user_id === userId)
      );
    });
  },

  /** Removes every state row of a user (used when a user starts a brand-new conversation). */
  clearPendingForUser(userId: string): void {
    dbService.transact(db => {
      for (const row of db.conversation_states || []) {
        if (row.user_id === userId) row.pending = null;
      }
    });
  }
};

export function buildPending(params: {
  kind: PendingAction['kind'];
  intent: IntentName;
  entities: IntentEntities;
  missing?: string[];
  question: string;
  targetId?: string;
  options?: Array<{ id: string; label: string }>;
}): PendingAction {
  const ttlMs = getAIConfig().memory.pendingActionTtlMinutes * 60 * 1000;
  const now = Date.now();
  return {
    kind: params.kind,
    intent: params.intent,
    entities: params.entities,
    missing: params.missing || [],
    question: params.question,
    targetId: params.targetId,
    options: params.options,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString()
  };
}

export function rememberRecord(state: ConversationState, kind: RecordKind, id: string, turn?: number): void {
  state.last_refs[kind] = { id, at: new Date().toISOString(), ...(turn !== undefined ? { turn } : {}) };
  state.last_kind = kind;
}

export function forgetRecord(state: ConversationState, kind: RecordKind, id: string): void {
  if (state.last_refs[kind]?.id === id) {
    delete state.last_refs[kind];
    if (state.last_kind === kind) state.last_kind = undefined;
  }
}
