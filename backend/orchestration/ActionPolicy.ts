import { getAIConfig } from '../providers/modelConfig.js';
import { hasExplicitRequestMarker } from '../agents/intentHeuristics.js';
import { ActionRequest, IntentResult, MUTATING_INTENTS } from './types.js';

/**
 * Action Authorization Policy.
 *
 * The single place that decides whether an operation that would create, change or delete a
 * student record may run. It is deterministic code, evaluated after intent detection and
 * before any agent is invoked.
 *
 * Principle: a model's confidence is never an authorization. An operation runs only when
 * there is EVIDENCE that the student asked for it — one of:
 *
 *   a. the message itself is phrased as a request ("remind me…", "register…", "delete…");
 *   b. the message answers a clarification Xena asked about a request already made;
 *   c. the student said yes to an offer Xena made (a stored pending offer, or an offer
 *      made in the conversation's previous reply);
 *   d. the message is nothing but a time or a date, said right after Xena created or changed
 *      a reminder or event: it adjusts that record ("At 8 PM").
 *
 * Confidence can only take authorization away (a low-confidence request is confirmed
 * first); it can never grant it.
 */

export type PolicyDecision = 'not_applicable' | 'authorized' | 'blocked_not_explicit' | 'blocked_low_confidence';

export interface PolicyInput {
  action: ActionRequest;
  classification: IntentResult;
  /** The student's message, verbatim. */
  text: string;
  /** True when this turn continues a pending request (clarification answered, or offer confirmed). */
  continuing: boolean;
  /** True when Xena's previous reply offered an action and this message begins by accepting it. */
  acceptedOffer: boolean;
  /**
   * True when Xena created or changed a reminder or event in the previous turn and this
   * message is nothing but a time or a date ("At 8 PM", "On Friday").
   */
  refinesLastRecord?: boolean;
}

export interface PolicyVerdict {
  decision: PolicyDecision;
  /** Stable rule identifier, recorded in the turn trace. */
  rule: string;
}

/** Languages in which request phrasing can be verified independently of the model. */
function requestPhrasingVerifiable(language: string): boolean {
  const code = (language || '').toLowerCase();
  return code.startsWith('en') || code.startsWith('fr');
}

export function authorizeAction(input: PolicyInput): PolicyVerdict {
  const { action, classification, text } = input;

  // Reads and conversation change nothing: no authorization needed.
  if (!MUTATING_INTENTS.has(action.intent)) return { decision: 'not_applicable', rule: 'policy:read_only' };

  // The classifier itself found no request: Xena may offer, never execute.
  if (!action.explicit) return { decision: 'blocked_not_explicit', rule: 'policy:no_explicit_request_reported' };

  // Evidence (b) and stored-offer part of (c): decided in an earlier turn of this exchange.
  if (classification.source === 'state' || input.continuing) return { decision: 'authorized', rule: 'policy:continues_authorized_request' };

  // Evidence (c): acceptance of the offer made in the previous reply.
  if (input.acceptedOffer) return { decision: 'authorized', rule: 'policy:accepted_conversational_offer' };

  // Evidence (d): a bare time or date right after Xena handled a reminder or event can only
  // be a detail of that record. It may adjust that record, and nothing else.
  if (input.refinesLastRecord && (action.intent === 'update_reminder' || action.intent === 'update_event')) {
    return { decision: 'authorized', rule: 'policy:refines_record_just_handled' };
  }

  // The deterministic classifier only ever reports explicit when command grammar matched.
  if (classification.source === 'heuristic') return { decision: 'authorized', rule: 'policy:explicit_command_grammar' };

  // Model classification: its judgement is checked against the message itself.
  const threshold = getAIConfig().intent.actionConfidenceThreshold;
  if (requestPhrasingVerifiable(classification.language)) {
    if (!hasExplicitRequestMarker(text)) {
      return { decision: 'blocked_not_explicit', rule: 'policy:veto_no_request_phrasing' };
    }
    if (classification.confidence < threshold) {
      return { decision: 'blocked_low_confidence', rule: 'policy:confirm_low_confidence' };
    }
    return { decision: 'authorized', rule: 'policy:explicit_request_verified' };
  }

  // A language whose phrasing cannot be verified here: the request is confirmed with the
  // student unless the classification is very confident, and even then never on confidence
  // alone — the classifier must also have reported an explicit request (checked above).
  if (classification.confidence < Math.max(threshold, 0.85)) {
    return { decision: 'blocked_low_confidence', rule: 'policy:confirm_unverifiable_language' };
  }
  return { decision: 'authorized', rule: 'policy:explicit_request_unverified_language' };
}
