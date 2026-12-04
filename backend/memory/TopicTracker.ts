import crypto from 'crypto';
import { getAIConfig } from '../providers/modelConfig.js';
import type {
  ConversationState, FocusEntity, IntentName, IntentResult, PendingAction, TopicThread
} from '../orchestration/types.js';
import { relevanceScore, tokenize } from './relevance.js';
import { foldAccents, matchFolded } from '../utils/textFold.js';

/**
 * Topic Tracker — Layer B of the context model (active conversation context).
 *
 * A conversation is not one permanent topic. Students digress ("by the way, what is the
 * difference between RAM and ROM?") and come back ("okay, let's return to my examination").
 * This module keeps a small set of topic threads per conversation:
 *
 *   - the ACTIVE thread, with a few of the student's own statements about it;
 *   - SUSPENDED threads, each keeping its notes and — if a request was left unfinished —
 *     the clarification that was open, so it can be picked up exactly where it stopped.
 *
 * It also tracks the FOCUS: the specific things the discussion revolves around (a subject
 * code, a named event, a date), which is what lets "it", "that one" or a bare "CSC305" be
 * understood.
 *
 * Everything here is conversational memory. It never stores or replaces structured records.
 */

const MAX_TOPICS = 6;
const MAX_NOTES = 4;
const MAX_FOCUS = 8;

// Note: no trailing \b — it does not hold after an accented letter such as "à".
const RETURN_PHRASE = /\b(?:let'?s (?:go|get|come) back to|let'?s return to|(?:going|getting|coming|go|get|come) back to|back to|return(?:ing)? to|as (?:i|we) (?:was|were) saying|where were we|can we (?:go back|return|get back) to|let'?s (?:continue|carry on|resume)(?: with)?|what we were (?:discussing|talking about)(?: earlier| before)?|revenons(?: en)? (?:[àa]|au|aux|sur)|retournons (?:[àa]|au|aux)|pour (?:en )?revenir (?:[àa]|au|aux)|reprenons|on en [ée]tait o[uù]|ce dont (?:on|nous) parlions?)(?=[\s:,.!?]|$)[\s:,]*(.*)$/i;
const NEW_TOPIC_PHRASE = /^(?:by the way|btw|unrelated(?:ly)?|quick question|on another note|another thing|changing (?:the )?subject|different (?:question|topic)|oh[, ]+(?:and )?by the way|au fait|sinon|autre chose|rien [àa] voir|petite question|d'ailleurs)\b/i;

const INTENT_LABEL: Partial<Record<IntentName, string>> = {
  create_reminder: 'reminder', update_reminder: 'reminder', delete_reminder: 'reminder', list_reminders: 'reminders',
  create_event: 'event', update_event: 'event', delete_event: 'event', list_events: 'events',
  generate_plan: 'day plan', update_plan: 'day plan', retrieve_plan: 'day plan',
  study_tracking_query: 'study progress',
  vault_save: 'vault note', vault_retrieve: 'vault', vault_update: 'vault note', vault_delete: 'vault note'
};

export interface TopicSignal {
  shift: 'continue' | 'new' | 'return';
  /** For 'return': the words naming the topic to go back to, if any. */
  target?: string;
}

/** Deterministic reading of explicit topic markers in the student's message. */
export function detectTopicSignal(text: string): TopicSignal | null {
  const trimmed = text.trim();
  // Matched on accent-folded text (see utils/textFold.ts); the topic words keep their accents.
  const back = matchFolded(RETURN_PHRASE, trimmed);
  if (back) {
    const target = (back[1] || '').replace(/^(?:my|the|our|mon|ma|mes|le|la|les|l')\s*/i, '').replace(/[.?!]+$/, '').trim();
    return { shift: 'return', target: target || undefined };
  }
  if (NEW_TOPIC_PHRASE.test(foldAccents(trimmed))) return { shift: 'new' };
  return null;
}

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}

function fallbackLabel(text: string, intent: IntentName, entityTitle?: string): string {
  const base = INTENT_LABEL[intent];
  if (base) return entityTitle ? `${base}: ${clip(entityTitle, 40)}` : base;
  // The marker phrase ("by the way", "au fait") is not part of the topic.
  const words = tokenize(text.replace(NEW_TOPIC_PHRASE, ' ')).slice(0, 4);
  return words.length ? words.join(' ') : 'conversation';
}

function activeTopic(state: ConversationState): TopicThread | undefined {
  return (state.topics || []).slice().reverse().find(t => t.status === 'active');
}

function newTopic(label: string, turn: number): TopicThread {
  return { id: `topic-${crypto.randomBytes(4).toString('hex')}`, label: clip(label, 60), status: 'active', startedTurn: turn, lastTurn: turn, notes: [] };
}

function refreshPending(pending: PendingAction): PendingAction {
  const ttlMs = getAIConfig().memory.pendingActionTtlMinutes * 60 * 1000;
  return { ...pending, expiresAt: new Date(Date.now() + ttlMs).toISOString() };
}

export interface TopicUpdate {
  shift: 'continue' | 'new' | 'return';
  active: TopicThread;
  /** Set when the student went back to an earlier thread. */
  resumed?: TopicThread;
  /** The unfinished request that came back with the resumed thread, if it had one. */
  resumedPending?: PendingAction;
}

export const topicTracker = {
  active: activeTopic,

  suspended(state: ConversationState): TopicThread[] {
    return (state.topics || []).filter(t => t.status === 'suspended');
  },

  /**
   * Updates the topic threads for one student message. Mutates `state.topics`.
   * `parkPending` is an unfinished clarification being set aside by this message (a new
   * request superseded it): it is attached to the thread being suspended instead of lost.
   */
  update(state: ConversationState, params: {
    text: string;
    classification: IntentResult;
    turn: number;
    parkPending?: PendingAction | null;
  }): TopicUpdate {
    const { text, classification, turn } = params;
    state.topics = state.topics || [];
    const current = activeTopic(state);
    const explicit = detectTopicSignal(text);
    const isConversational = classification.intent === 'conversation' || classification.intent === 'general_question';

    // Explicit wording wins; otherwise the classifier's reading; otherwise a lexical check.
    let shift: TopicSignal['shift'] = explicit?.shift || classification.topicShift || 'continue';
    if (!explicit && !classification.topicShift && current && isConversational) {
      const overlap = relevanceScore(text, `${current.label} ${current.notes.join(' ')}`);
      const isQuestion = /\?\s*$/.test(text.trim());
      if (overlap === 0 && isQuestion && tokenize(text).length >= 3) shift = 'new';
    }
    // A new kind of request while another thread is active is a new thread.
    if (shift === 'continue' && current && !isConversational && !classification.continuesPending) {
      const wanted = INTENT_LABEL[classification.intent];
      if (wanted && !current.label.startsWith(wanted)) shift = 'new';
    }
    // Something set aside this turn means the student moved to a different thread.
    if (shift === 'continue' && params.parkPending) shift = 'new';

    const note = isConversational || classification.continuesPending ? clip(text, 140) : '';

    if (shift === 'return') {
      const candidates = state.topics.filter(t => t.status === 'suspended');
      const query = explicit?.target || text;
      const ranked = candidates
        .map(t => ({ t, score: relevanceScore(query, `${t.label} ${t.notes.join(' ')} ${t.pending?.intent.replace(/_/g, ' ') || ''}`) }))
        .sort((a, b) => b.score - a.score || b.t.lastTurn - a.t.lastTurn);
      const target = ranked[0]?.t;
      if (target) {
        if (current) {
          current.status = 'suspended';
          if (params.parkPending) current.pending = params.parkPending;
        }
        target.status = 'active';
        target.lastTurn = turn;
        const resumedPending = target.pending ? refreshPending(target.pending) : undefined;
        target.pending = null;
        state.topics = [...state.topics.filter(t => t.id !== target.id), target];
        return { shift, active: target, resumed: target, resumedPending };
      }
      // Nothing to go back to: carry on with the current thread.
      shift = 'continue';
    }

    if (shift === 'new' || !current) {
      if (current) {
        current.status = 'suspended';
        if (params.parkPending) current.pending = params.parkPending;
      }
      const created = newTopic(classification.topic || fallbackLabel(text, classification.intent, classification.entities.title), turn);
      if (note) created.notes.push(note);
      state.topics.push(created);
      if (state.topics.length > MAX_TOPICS) {
        // Drop the oldest suspended thread that holds no unfinished request.
        const droppable = state.topics.findIndex(t => t.status === 'suspended' && !t.pending);
        state.topics.splice(droppable >= 0 ? droppable : 0, 1);
      }
      return { shift: current ? 'new' : 'continue', active: created };
    }

    current.lastTurn = turn;
    if (classification.topic && current.notes.length === 0) current.label = clip(classification.topic, 60);
    if (note) current.notes = [...current.notes, note].slice(-MAX_NOTES);
    return { shift: 'continue', active: current };
  },

  /** Records the specific things the discussion now revolves around. Mutates `state.focus`. */
  trackFocus(state: ConversationState, params: { text: string; classification: IntentResult; turn: number; recordTitles?: string[] }): void {
    const focus: FocusEntity[] = state.focus ? state.focus.slice() : [];
    const add = (value: string, kind: FocusEntity['kind']) => {
      const clean = clip(value, 60);
      if (clean.length < 2) return;
      const existing = focus.findIndex(f => f.value.toLowerCase() === clean.toLowerCase());
      if (existing >= 0) focus.splice(existing, 1);
      focus.push({ value: clean, kind, turn: params.turn });
    };

    // Course / subject codes such as CSC305 or MAT 201.
    for (const code of params.text.match(/\b[A-Z]{2,4}\s?\d{3}\b/g) || []) add(code.replace(/\s+/, ''), 'subject');
    for (const entity of params.classification.salientEntities || []) add(entity, 'thing');
    if (params.classification.entities.title) add(params.classification.entities.title, 'record');
    if (params.classification.entities.date) add(params.classification.entities.date, 'date');
    for (const title of params.recordTitles || []) add(title, 'record');

    state.focus = focus.slice(-MAX_FOCUS);
  },

  /** A compact description of the conversation's threads and focus, for model context. */
  describe(state: ConversationState): string[] {
    const lines: string[] = [];
    const current = activeTopic(state);
    if (current) lines.push(`- Active topic: ${current.label}`);
    const suspended = (state.topics || []).filter(t => t.status === 'suspended').slice(-3);
    if (suspended.length) {
      lines.push(`- Earlier topics the student may return to: ${suspended.map(t => `${t.label}${t.pending ? ' (unfinished request)' : ''}`).join('; ')}`);
    }
    if (state.focus && state.focus.length) {
      lines.push(`- Currently about: ${state.focus.slice(-5).map(f => f.value).join(', ')}`);
    }
    return lines;
  }
};
