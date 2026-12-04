import type {
  ActionRequest, AgentName, AgentResult, IntentEntities, IntentName, LegacyActionResult, PendingAction, ToolResult
} from '../orchestration/types.js';
import type { ToolContext, ToolRegistry } from '../tools/ToolRegistry.js';
import type { TurnContext } from '../memory/ContextManager.js';
import { buildPending } from '../memory/ConversationStateStore.js';
import { relevanceScore } from '../memory/relevance.js';
import { normalizeText } from '../tools/shared.js';
import { TemplateLang, formatDateLabel, formatTimeLabel } from './language.js';

export interface AgentInput {
  userId: string;
  /** The student's current message, verbatim. */
  text: string;
  /** The authorised operation (intent + validated entities). */
  action: ActionRequest;
  ctx: TurnContext;
  toolCtx: ToolContext;
  tools: ToolRegistry;
  lang: TemplateLang;
  channel: 'chat' | 'voice';
  /** The pending question this turn answers, if any (already merged into action.entities). */
  pending: PendingAction | null;
  /** Turn counter; used only to vary the wording of confirmations from one turn to the next. */
  variant?: number;
}

/** Picks the English or French wording. */
export function L(lang: TemplateLang, en: string, fr: string): string {
  return lang === 'fr' ? fr : en;
}

/**
 * Chooses one of several equivalent phrasings, rotating with the turn counter, so three
 * reminders in a row are not confirmed with the same sentence three times. Every option
 * must state the same verified facts.
 */
export function vary<T>(input: Pick<AgentInput, 'variant'>, options: T[]): T {
  return options[Math.abs(input.variant || 0) % options.length];
}

export function when(date: string, time: string | undefined, input: Pick<AgentInput, 'ctx' | 'lang'>): string {
  const day = formatDateLabel(date, input.ctx.now.date, input.lang);
  if (!time || !/^\d{1,2}:\d{2}/.test(time)) return day;
  return `${day} ${L(input.lang, 'at', 'à')} ${formatTimeLabel(time, input.lang)}`;
}

// ---------------------------------------------------------------------------------------
// Result builders
// ---------------------------------------------------------------------------------------

export function clarification(
  agent: AgentName,
  input: AgentInput,
  params: { missing: string[]; question: string; entities?: IntentEntities; targetId?: string; options?: Array<{ id: string; label: string }>; kind?: PendingAction['kind']; legacy?: LegacyActionResult }
): AgentResult {
  const pending = buildPending({
    kind: params.kind || 'clarification',
    intent: input.action.intent,
    entities: params.entities || input.action.entities,
    missing: params.missing,
    question: params.question,
    targetId: params.targetId,
    options: params.options
  });
  return {
    agent,
    intent: input.action.intent,
    outcome: 'needs_clarification',
    toolResults: [],
    summary: params.question,
    question: params.question,
    pending,
    legacy: params.legacy
  };
}

export function failure(agent: AgentName, intent: IntentName, summary: string, toolResults: ToolResult[] = [], legacy?: LegacyActionResult): AgentResult {
  return { agent, intent, outcome: 'failed', toolResults, summary, legacy };
}

export function legacyResult(
  intent: string,
  targetModule: string,
  action: LegacyActionResult['action'],
  success: boolean,
  summary: string,
  data?: any,
  error?: string
): LegacyActionResult {
  return { intent, targetModule, action, success, summary, data, error };
}

// ---------------------------------------------------------------------------------------
// Target resolution for update / delete
// ---------------------------------------------------------------------------------------

export interface Candidate {
  id: string;
  title: string;
  date?: string;
  time?: string;
  label: string;
}

export type Resolution =
  | { status: 'found'; candidate: Candidate; via: 'pending' | 'option' | 'title' | 'last' | 'only' }
  | { status: 'ambiguous'; options: Candidate[] }
  | { status: 'none' };

const ORDINALS: Array<[RegExp, number]> = [
  [/\b(?:first|1st|premier|premi[èe]re|one|un|une)\b|^\s*1\s*[.)]?\s*$/i, 0],
  [/\b(?:second|2nd|deuxi[èe]me|two|deux)\b|^\s*2\s*[.)]?\s*$/i, 1],
  [/\b(?:third|3rd|troisi[èe]me|three|trois)\b|^\s*3\s*[.)]?\s*$/i, 2],
  [/\b(?:fourth|4th|quatri[èe]me|four|quatre)\b|^\s*4\s*[.)]?\s*$/i, 3],
  [/\b(?:fifth|5th|cinqui[èe]me|five|cinq)\b|^\s*5\s*[.)]?\s*$/i, 4]
];

function titleScore(wanted: string, title: string): number {
  const a = normalizeText(wanted);
  const b = normalizeText(title);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (b.includes(a) || a.includes(b)) return 0.9;
  return relevanceScore(wanted, title);
}

/**
 * Decides which existing record an update/delete refers to. Never guesses between
 * several plausible records: an ambiguous reference comes back as options to ask about.
 */
export function resolveTarget(params: {
  candidates: Candidate[];
  entities: IntentEntities;
  text: string;
  lastRefId?: string;
  pending: PendingAction | null;
}): Resolution {
  const { candidates, entities, pending } = params;
  const byId = new Map(candidates.map(c => [c.id, c]));

  // 1. The target was already settled in an earlier turn of this exchange.
  if (pending?.targetId && byId.has(pending.targetId)) {
    return { status: 'found', candidate: byId.get(pending.targetId)!, via: 'pending' };
  }

  // 2. The student is answering "which one?".
  if (pending?.options && pending.options.length > 0) {
    const options = pending.options.map(o => byId.get(o.id)).filter((c): c is Candidate => Boolean(c));
    if (/\b(?:last|dernier|derni[èe]re)\b/i.test(params.text) && options.length) {
      return { status: 'found', candidate: options[options.length - 1], via: 'option' };
    }
    for (const [pattern, index] of ORDINALS) {
      if (pattern.test(params.text) && options[index]) return { status: 'found', candidate: options[index], via: 'option' };
    }
    const scored = options.map(c => ({ c, score: Math.max(titleScore(params.text, c.title), entities.targetTitle ? titleScore(entities.targetTitle, c.title) : 0) }))
      .sort((a, b) => b.score - a.score);
    if (scored.length && scored[0].score >= 0.5 && (scored.length === 1 || scored[0].score - scored[1].score > 0.05)) {
      return { status: 'found', candidate: scored[0].c, via: 'option' };
    }
    if (options.length) return { status: 'ambiguous', options };
  }

  let pool = candidates;
  if (entities.targetDate) {
    pool = pool.filter(c => c.date === entities.targetDate);
    if (pool.length === 0) return { status: 'none' };
  }

  // 3. Named by (part of) its title.
  if (entities.targetTitle) {
    const scored = pool.map(c => ({ c, score: titleScore(entities.targetTitle!, c.title) })).sort((a, b) => b.score - a.score);
    const good = scored.filter(s => s.score >= 0.5);
    if (good.length === 1 || (good.length > 1 && good[0].score - good[1].score > 0.05)) {
      return { status: 'found', candidate: good[0].c, via: 'title' };
    }
    if (good.length > 1) return { status: 'ambiguous', options: good.slice(0, 5).map(s => s.c) };
    // Words that match nothing: fall through only for an explicit "that one" reference.
    if (entities.targetReference !== 'last') return { status: 'none' };
  }

  // 4. "it" / "that" / no name: the record this conversation last touched.
  if (params.lastRefId) {
    const last = pool.find(c => c.id === params.lastRefId);
    if (last && (entities.targetReference === 'last' || !entities.targetTitle)) {
      return { status: 'found', candidate: last, via: 'last' };
    }
  }

  // 5. Only one record it could be.
  if (pool.length === 1) return { status: 'found', candidate: pool[0], via: 'only' };
  if (pool.length === 0) return { status: 'none' };
  return { status: 'ambiguous', options: pool.slice(0, 5) };
}

export function optionList(options: Candidate[]): string {
  return options.map((o, i) => `${i + 1}. ${o.label}`).join('\n');
}

export function toOptions(options: Candidate[]): Array<{ id: string; label: string }> {
  return options.map(o => ({ id: o.id, label: o.label }));
}

/** Copies only defined values of `next` over `base` (used to merge an answer into a pending request). */
export function mergeEntities(base: IntentEntities, next: IntentEntities): IntentEntities {
  const merged: IntentEntities = { ...base };
  for (const [key, value] of Object.entries(next) as Array<[keyof IntentEntities, any]>) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    (merged as any)[key] = value;
  }
  // A freshly supplied clock time settles any earlier AM/PM ambiguity.
  if (next.time) delete merged.ambiguousHour;
  return merged;
}
