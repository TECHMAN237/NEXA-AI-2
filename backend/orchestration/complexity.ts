import type { ModelTask } from '../providers/modelConfig.js';
import type { ConversationState, IntentResult } from './types.js';

/**
 * Request complexity classification — the input to adaptive model routing.
 *
 *   LEVEL 0  simple interaction      greetings, acknowledgements, short social exchanges
 *   LEVEL 1  simple understanding    a basic question, a straightforward single request
 *   LEVEL 2  contextual reasoning    follow-ups, references to earlier messages, resumed topics
 *   LEVEL 3  advanced reasoning      multi-constraint planning, several operations, trade-offs
 *   LEVEL 4  high-complexity         long, intertwined, multi-step problems
 *
 * The level is computed from observable properties of the request (length, references to
 * context, number of tasks and constraints, the classifier's own complexity reading). It is
 * deliberately not a model call: routing must not cost a round-trip.
 */

export type ComplexityLevel = 0 | 1 | 2 | 3 | 4;

export interface ComplexityAssessment {
  level: ComplexityLevel;
  /** Why this level was chosen (content-free, for the turn trace). */
  signals: string[];
}

const SOCIAL = /^(?:hi|hello|hey|yo|good (?:morning|afternoon|evening|night)|thanks?(?: you)?(?: so much| a lot)?|thank you|ok(?:ay)?|cool|great|nice|perfect|got it|alright|bye|see you|bonjour|salut|coucou|bonsoir|merci(?: beaucoup)?|d'accord|super|parfait|[àa] plus|au revoir)[\s!.,?]*$/i;
const CONTEXT_REFERENCE = /\b(?:it|that|this|those|these|them|the (?:first|second|third|last|previous|same|other) (?:one|activity|task|block)?|earlier|before|again|instead|as (?:i|we) said|like (?:i|we) said|what (?:i|we) (?:said|discussed|talked about)|you (?:said|suggested|mentioned)|why did you|ça|cela|celui[- ]l[àa]|celle[- ]l[àa]|le premier|la premi[èe]re|le deuxi[èe]me|le dernier|tout [àa] l'heure|comme (?:je|on) disai[st]|plut[oô]t|pourquoi as[- ]tu)\b/i;
const CONSTRAINT = /\b(?:but|unless|except|only if|as long as|before|after|between|until|at least|at most|no more than|without|priorit|deadline|conflict|overlap|balance|trade[- ]?off|mais|sauf|seulement si|avant|apr[èe]s|entre|jusqu'[àa]|au moins|au plus|sans|priorit[ée]|[ée]ch[ée]ance)\b/gi;
const REASONING_REQUEST = /\b(?:explain (?:why|how)|why (?:is|are|do|does|did|should|would)|compare|difference between|pros and cons|analy[sz]e|evaluate|what would happen|step by step|prove|derive|strategy|how should i|what is the best way|explique (?:pourquoi|comment)|pourquoi|compare[rz]?|diff[ée]rence entre|analyse|strat[ée]gie|comment devrais[- ]je)\b/i;

export function assessComplexity(text: string, classification: IntentResult, state: ConversationState, resumedTopic: boolean): ComplexityAssessment {
  const signals: string[] = [];
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const tasks = classification.entities.tasks?.length || 0;
  const operations = 1 + classification.additionalActions.length;
  const constraints = (text.match(CONSTRAINT) || []).length;
  const isConversational = classification.intent === 'conversation' || classification.intent === 'general_question';

  let level: ComplexityLevel = 1;

  if (SOCIAL.test(text.trim()) || (isConversational && words <= 3 && !/\?/.test(text))) {
    level = 0;
    signals.push('social_or_very_short');
  }

  const contextual =
    CONTEXT_REFERENCE.test(text) || classification.continuesPending || resumedTopic ||
    Boolean(state.pending) || classification.topicShift === 'return';
  if (contextual && level < 2) {
    level = 2;
    signals.push('depends_on_conversation_context');
  }

  if (classification.complexity === 'moderate' && level < 2) {
    level = 2;
    signals.push('classifier:moderate');
  }
  if (isConversational && REASONING_REQUEST.test(text) && words >= 8 && level < 2) {
    level = 2;
    signals.push('asks_for_reasoning');
  }

  if (tasks >= 3 || operations >= 2 || constraints >= 2 || classification.complexity === 'complex') {
    level = 3;
    if (tasks >= 3) signals.push(`tasks:${tasks}`);
    if (operations >= 2) signals.push(`operations:${operations}`);
    if (constraints >= 2) signals.push(`constraints:${constraints}`);
    if (classification.complexity === 'complex') signals.push('classifier:complex');
  }

  if (level === 3 && (words >= 60 || tasks >= 6 || operations >= 3 || (constraints >= 4 && tasks >= 3))) {
    level = 4;
    signals.push('long_or_many_interdependent_parts');
  }

  if (signals.length === 0) signals.push('single_clear_request');
  return { level, signals };
}

/**
 * Model task for a CONVERSATIONAL reply at a given complexity level.
 *
 *   0      -> the fast, low-cost model
 *   1 - 2  -> the default conversational model
 *   3 - 4  -> the advanced-reasoning model, only for questions that actually ask for reasoning
 */
export function conversationTaskFor(level: ComplexityLevel, classification: IntentResult, text: string): ModelTask {
  if (level === 0) return 'simple_conversation';
  if (level >= 3 && classification.intent === 'general_question' && REASONING_REQUEST.test(text)) return 'complex_reasoning';
  return 'conversation';
}
