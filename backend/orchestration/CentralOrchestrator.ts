import { dbService } from '../server/db.js';
import { getAIConfig } from '../providers/modelConfig.js';
import type { ModelProvider } from '../providers/types.js';
import { ModelRouter } from './ModelRouter.js';
import { agentRegistry } from './AgentRegistry.js';
import {
  ActionRequest, AgentName, AgentResult, INTENT_TO_AGENT, IntentEntities, IntentName, IntentResult,
  LegacyActionResult, PendingAction, TopicThread, TurnInput, TurnResult
} from './types.js';
import { topicTracker } from '../memory/TopicTracker.js';
import { assessComplexity, ComplexityAssessment } from './complexity.js';
import { validateAgentResult } from './AgentContracts.js';
import { RequestTrace, TurnDecision } from '../observability/RequestTrace.js';
import { createToolRegistry, ToolRegistry, ToolContext } from '../tools/index.js';
import { buildTurnContext, TurnContext } from '../memory/ContextManager.js';
import { buildPending, conversationStateStore, forgetRecord, rememberRecord } from '../memory/ConversationStateStore.js';
import { summaryStore } from '../memory/ConversationSummary.js';
import { normalizeUserInput } from '../server/contextualNormalizer.js';
import { classifyIdentityOrCapability, generateAuthoritativeIdentityResponse } from '../server/XenaIdentity.js';
import { IntentAgent } from '../agents/IntentAgent.js';
import { ConversationAgent } from '../agents/ConversationAgent.js';
import { ResponseAgent } from '../agents/ResponseAgent.js';
import { MemoryAgent } from '../agents/MemoryAgent.js';
import { PlanningAgent } from '../agents/PlanningAgent.js';
import { reminderAgent } from '../agents/ReminderAgent.js';
import { eventAgent } from '../agents/EventAgent.js';
import { vaultAgent } from '../agents/VaultAgent.js';
import { studyTrackingAgent } from '../agents/StudyTrackingAgent.js';
import { AgentInput, L, mergeEntities, when } from '../agents/shared.js';
import {
  detectOfferInReply, handledInPreviousTurn, heuristicClassify, isAffirmation, isBareWhenExpression, isNegation,
  startsWithAffirmation
} from '../agents/intentHeuristics.js';
import { authorizeAction } from './ActionPolicy.js';
import { TemplateLang, templateLang } from '../agents/language.js';

/**
 * XENA INTELLIGENT ORCHESTRATION ENGINE — Central Orchestrator.
 *
 * The single decision-making component for a user turn. Agents never act on their own and
 * never call each other; everything flows through here:
 *
 *   input processing  -> normalise the message, resolve user / conversation / timezone
 *   context retrieval -> short-term window, rolling summary, conversation state
 *   fast paths        -> identity questions, yes/no to a pending question
 *   intent detection  -> Intent Agent (model, or deterministic fallback)
 *   authorization     -> a record changes only on an explicit request (gate below)
 *   delegation        -> exactly one specialised agent per operation, with only its tools
 *   execution         -> tools run in the backend and report verified results
 *   response          -> Conversation Agent or Response Agent phrases the reply
 *   continuity        -> state saved, message persisted, summary refreshed in the background
 *
 * The orchestrator depends on the ModelProvider interface only; no vendor SDK is imported.
 */

const LEGACY_INTENT: Record<IntentName, string> = {
  conversation: 'NORMAL_CHAT',
  general_question: 'NORMAL_CHAT',
  clarification_required: 'AMBIGUOUS',
  create_reminder: 'REMINDER',
  update_reminder: 'REMINDER',
  delete_reminder: 'REMINDER',
  list_reminders: 'REMINDER',
  create_event: 'EVENT',
  update_event: 'EVENT',
  delete_event: 'EVENT',
  list_events: 'VIEW_UPCOMING_EVENTS',
  generate_plan: 'PLANNING',
  update_plan: 'PLANNING',
  retrieve_plan: 'PLANNING',
  study_tracking_query: 'STUDY_TRACKING',
  vault_save: 'MEMORY_VAULT',
  vault_retrieve: 'MEMORY_VAULT',
  vault_update: 'MEMORY_VAULT',
  vault_delete: 'MEMORY_VAULT'
};

const CONVERSATIONAL: ReadonlySet<IntentName> = new Set<IntentName>(['conversation', 'general_question', 'clarification_required']);

type GateDecision = TurnDecision['gate'];

function fastPathIntent(intent: IntentName, language: string, reason: string, source: IntentResult['source']): IntentResult {
  return {
    intent,
    confidence: 1,
    explicitActionRequested: false,
    requiresClarification: false,
    continuesPending: false,
    language,
    complexity: 'simple',
    entities: {},
    additionalActions: [],
    reasoningSummary: reason,
    source
  };
}

export interface OrchestratorDeps {
  providers: Map<string, ModelProvider>;
  router?: ModelRouter;
  tools?: ToolRegistry;
}

export class CentralOrchestrator {
  readonly router: ModelRouter;
  readonly tools: ToolRegistry;
  readonly intentAgent: IntentAgent;
  readonly conversationAgent: ConversationAgent;
  readonly responseAgent: ResponseAgent;
  readonly memoryAgent: MemoryAgent;
  readonly planningAgent: PlanningAgent;

  private inFlight = new Map<string, Promise<TurnResult>>();
  private completedTurns = new Map<string, { at: number; result: TurnResult }>();
  private userLocks = new Map<string, Promise<unknown>>();

  constructor(deps: OrchestratorDeps) {
    this.router = deps.router || new ModelRouter(deps.providers);
    this.tools = deps.tools || createToolRegistry();
    this.intentAgent = new IntentAgent(this.router);
    this.conversationAgent = new ConversationAgent(this.router);
    this.responseAgent = new ResponseAgent(this.router);
    this.memoryAgent = new MemoryAgent(this.router);
    this.planningAgent = new PlanningAgent(this.router);
  }

  // -------------------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------------------

  /** Handles one user turn end to end. Never throws for model or tool failures. */
  async handleTurn(input: TurnInput): Promise<TurnResult> {
    const text = (input.text || '').trim();
    const key = input.clientTurnId
      ? `${input.userId}|turn:${input.clientTurnId}`
      : `${input.userId}|text:${text.toLowerCase()}`;

    // A retry of a turn that already finished: answer from the first execution.
    if (input.clientTurnId) {
      const done = this.completedTurns.get(key);
      if (done && Date.now() - done.at <= Math.max(getAIConfig().turnDedupeWindowMs, 1000)) {
        return { ...done.result, deduplicated: true };
      }
    }
    // The same turn is still being processed: share its outcome rather than run it twice.
    const running = this.inFlight.get(key);
    if (running) {
      const result = await running;
      return { ...result, deduplicated: true };
    }

    const promise = this.withUserLock(input.userId, () => this.runTurn({ ...input, text }));
    this.inFlight.set(key, promise);
    try {
      const result = await promise;
      if (input.clientTurnId) {
        this.completedTurns.set(key, { at: Date.now(), result });
        this.pruneCompleted();
      }
      return result;
    } finally {
      this.inFlight.delete(key);
    }
  }

  /** Called when the student starts or clears a conversation: drops its volatile memory. */
  resetConversation(userId: string, conversationId: string, options: { dropSummary: boolean }): void {
    conversationStateStore.clear(userId, conversationId);
    if (options.dropSummary) summaryStore.delete(userId, conversationId);
  }

  /** Explains the current routing configuration (debug endpoint). */
  describe(): Record<string, unknown> {
    return {
      routes: this.router.describeRoutes(),
      agents: agentRegistry.list().map(a => ({ name: a.name, title: a.title, tools: a.tools, model_tasks: a.modelTasks, can_mutate: a.canMutate })),
      tools: this.tools.names()
    };
  }

  // -------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------

  private pruneCompleted(): void {
    if (this.completedTurns.size < 200) return;
    const cutoff = Date.now() - 5 * 60 * 1000;
    for (const [key, entry] of this.completedTurns) {
      if (entry.at < cutoff) this.completedTurns.delete(key);
    }
  }

  /** Turns of one user run one at a time, so conversation state is never updated concurrently. */
  private withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.userLocks.get(userId) || Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    const tracked = next.catch(() => undefined);
    this.userLocks.set(userId, tracked);
    tracked.then(() => {
      if (this.userLocks.get(userId) === tracked) this.userLocks.delete(userId);
    });
    return next;
  }


  private describeOffer(action: ActionRequest, ctx: TurnContext, lang: TemplateLang): { description: string; question: string } {
    const e = action.entities;
    const time = e.date ? ` ${when(e.date, e.time, { ctx, lang })}` : '';
    switch (action.intent) {
      case 'create_reminder':
        return {
          description: L(lang, `a reminder${e.title ? ` to ${e.title}` : ''}${time}`, `un rappel${e.title ? ` : ${e.title}` : ''}${time}`),
          question: L(lang, `Would you like me to set a reminder${e.title ? ` to ${e.title}` : ''}${time}?`, `Veux-tu que je crée un rappel${e.title ? ` : « ${e.title} »` : ''}${time} ?`)
        };
      case 'create_event':
        return {
          description: L(lang, `an event${e.title ? ` called "${e.title}"` : ''}${time}`, `un événement${e.title ? ` « ${e.title} »` : ''}${time}`),
          question: L(lang, `Would you like me to register ${e.title ? `"${e.title}"` : 'it'} as an event${time}?`, `Veux-tu que j'enregistre ${e.title ? `« ${e.title} »` : 'ça'} comme événement${time} ?`)
        };
      case 'generate_plan':
        return {
          description: L(lang, 'a schedule built from those tasks', 'un planning construit à partir de ces tâches'),
          question: L(lang, 'Would you like me to organise that into a schedule?', 'Veux-tu que j\'organise ça dans un planning ?')
        };
      case 'vault_save':
        return {
          description: L(lang, 'a note in the Vault', 'une note dans le coffre'),
          question: L(lang, 'Would you like me to keep that in your Vault?', 'Veux-tu que je garde ça dans ton coffre ?')
        };
      case 'delete_reminder': case 'delete_event': case 'vault_delete':
        return {
          description: L(lang, 'deleting that record', 'la suppression de cet élément'),
          question: L(lang, `Do you want me to delete ${e.targetTitle ? `"${e.targetTitle}"` : 'it'}?`, `Veux-tu que je supprime ${e.targetTitle ? `« ${e.targetTitle} »` : 'cet élément'} ?`)
        };
      default:
        return {
          description: L(lang, 'changing that record', 'la modification de cet élément'),
          question: L(lang, 'Do you want me to make that change?', 'Veux-tu que je fasse cette modification ?')
        };
    }
  }

  private async runAgent(agent: AgentName, input: AgentInput, trace: RequestTrace, complexity: IntentResult['complexity'], signal?: AbortSignal): Promise<AgentResult> {
    switch (agent) {
      case 'reminder': return reminderAgent.handle(input);
      case 'event': return eventAgent.handle(input);
      case 'vault': return vaultAgent.handle(input);
      case 'study_tracking': return studyTrackingAgent.handle(input);
      case 'planning': return this.planningAgent.handle(input, trace, complexity, signal);
      default:
        throw new Error(`Agent "${agent}" cannot execute operations`);
    }
  }

  /**
   * Runs an agent under its contract: a hard time limit, no exception escaping, and an
   * output that is validated before the orchestrator relies on it.
   */
  private async runAgentUnderContract(
    agent: AgentName, input: AgentInput, trace: RequestTrace, complexity: IntentResult['complexity'], signal?: AbortSignal
  ): Promise<AgentResult> {
    const definition = agentRegistry.get(agent);
    const intent = input.action.intent;
    const stopped = (summary: string, verified: AgentResult['toolResults'] = []): AgentResult =>
      ({ agent, intent, outcome: 'failed', toolResults: verified, summary });

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`agent_timeout:${agent}`)), definition.timeoutMs);
      timer.unref?.();
    });

    let result: AgentResult;
    try {
      result = await Promise.race([this.runAgent(agent, input, trace, complexity, signal), timeout]);
    } catch (err: any) {
      const timedOut = String(err?.message || '').startsWith('agent_timeout:');
      trace.note(timedOut ? `agent_timeout:${agent}` : `agent_error:${agent}`);
      if (!timedOut) console.error(`[ORCHESTRATOR] agent "${agent}" failed:`, err);
      return stopped(L(input.lang,
        'I couldn\'t finish that, so I stopped. Please check your items before trying again.',
        'Je n\'ai pas pu terminer, alors je me suis arrêtée. Vérifie tes éléments avant de réessayer.'));
    } finally {
      if (timer) clearTimeout(timer);
    }

    const violations = validateAgentResult(result, agent, intent);
    if (violations.length > 0) {
      trace.note(`contract_violation:${agent}:${[...new Set(violations.map(v => v.rule))].join('+')}`);
      console.error(`[ORCHESTRATOR] agent "${agent}" broke its output contract:`, violations);
      // Tool results are produced by the registry, not by the agent, so the successful
      // ones are still facts worth reporting.
      const verified = Array.isArray((result as any)?.toolResults) ? (result as AgentResult).toolResults.filter(t => t && t.ok === true && agentRegistry.canUseTool(agent, t.tool)) : [];
      return stopped(L(input.lang,
        'Something went wrong while I was handling that, so I stopped. Please check your items.',
        'Un problème est survenu pendant le traitement, alors je me suis arrêtée. Vérifie tes éléments.'), verified);
    }
    return result;
  }

  private persistUserMessage(conversationId: string, ctx: TurnContext, text: string, type: 'text' | 'voice' | 'system'): any {
    // A retried turn whose first attempt stored the message but never got a reply must not
    // leave the same message in the transcript twice.
    const last = ctx.historyMessages[ctx.historyMessages.length - 1];
    if (last && last.sender === 'user' && last.text === text && Date.now() - new Date(last.created_at).getTime() < 90 * 1000) {
      ctx.historyMessages.pop();
      if (ctx.history.length && ctx.history[ctx.history.length - 1].role === 'user') ctx.history.pop();
      return last;
    }
    return dbService.createMessage(conversationId, { sender: 'user', text, type });
  }

  private async runTurn(input: TurnInput): Promise<TurnResult> {
    const config = getAIConfig();
    const messageType = input.messageType || (input.channel === 'voice' ? 'voice' : 'text');
    const conversation = dbService.getOrCreateConversation(input.userId);
    const trace = new RequestTrace(input.userId, conversation.id, input.channel);

    // Time to first token: the moment the student first sees something of the reply.
    const onChunk = input.onChunk
      ? (chunk: string) => {
          if (trace.firstTokenMs === undefined && chunk) trace.firstTokenMs = Date.now() - trace.startedAt;
          input.onChunk!(chunk);
        }
      : undefined;

    let ctx!: TurnContext;
    let text = input.text;
    let userMessage: any = null;
    let complexity: ComplexityAssessment = { level: 1, signals: [] };
    let classification: IntentResult = fastPathIntent('conversation', 'en', 'not classified', 'fast_path');
    let agentName: AgentName = 'conversation';
    let gateDecision: GateDecision = 'not_applicable';
    const reasons: string[] = [];
    const results: AgentResult[] = [];
    let replyText = '';
    let status: TurnResult['status'] = 'ok';
    let effectiveIntent: IntentName = 'conversation';

    try {
      // ---- Input processing -----------------------------------------------------------
      await trace.time('input_processing', () => {
        const normalized = normalizeUserInput(input.text);
        text = (normalized.finalTranscript || input.text).trim();
      });

      // ---- Context retrieval ------------------------------------------------------------
      ctx = await trace.time('context_retrieval', () => buildTurnContext(input.userId, input.clientTimezone));
      userMessage = await trace.time('persistence', () => this.persistUserMessage(conversation.id, ctx, text, messageType));

      const state = ctx.state;
      const pendingAtStart: PendingAction | null = state.pending;
      const turnNumber = (state.turn_count || 0) + 1;
      let consumedPending = false;
      let continuing = false;
      let parkPending: PendingAction | null = null;
      let reply: { text: string } | null = null;

      // An offer Xena made in its previous reply is open for this one message only.
      const openOffer = state.open_question?.type === 'offer' && state.open_question.turn === (state.turn_count || 0)
        ? state.open_question
        : null;
      if (!openOffer) state.open_question = null;
      // "Yes", or "yes, but…": the student accepts what Xena offered — either in its previous
      // reply or as a stored offer/confirmation — possibly adding or changing details.
      const pendingOfferOpen = pendingAtStart !== null && pendingAtStart.kind !== 'clarification';
      const acceptedOffer = startsWithAffirmation(text) && (Boolean(openOffer) || pendingOfferOpen);
      // "At 8 PM", said right after Xena registered an event: nothing but a time, and nothing
      // else it could be about. Evaluated before this turn changes the state.
      const refinesLastRecord = !pendingAtStart && handledInPreviousTurn(state) && isBareWhenExpression(text);

      // ---- Fast path 1: authoritative identity / capability answers ---------------------
      // The identity handler matches loosely ("Qu'est-ce que je t'ai demandé de retenir ?"
      // looked like "what are you?"). A message the command grammar recognises as being about
      // the student's own records is never answered with Xena's self-description.
      const identity = classifyIdentityOrCapability(text, ctx.historyMessages.slice(-6));
      const aboutRecords = identity.isMatch && !CONVERSATIONAL.has(heuristicClassify(text, state, ctx.now).intent);
      if (identity.isMatch && !aboutRecords) {
        reasons.push('fast_path:identity_or_capability');
        classification = fastPathIntent('general_question', state.language || 'en', 'Question about Xena itself.', 'fast_path');
        effectiveIntent = 'general_question';
        const answer = generateAuthoritativeIdentityResponse(text, ctx.profile.fullName, {
          mode: input.channel === 'voice' ? 'voice' : 'chat',
          recentHistory: ctx.historyMessages.slice(-6)
        });
        reply = { text: answer };
        if (input.generateReply !== false) onChunk?.(answer);
      }

      // ---- Fast path 2: yes / no to a pending offer or confirmation ---------------------
      let primary: ActionRequest | null = null;
      if (!reply && pendingAtStart && isNegation(text)) {
        reasons.push('fast_path:pending_declined');
        consumedPending = true;
        state.pending = null;
        classification = fastPathIntent('conversation', state.language || 'en', 'The student declined the pending question.', 'state');
        const lang = templateLang(state.language);
        const answer = L(lang, 'No problem — I\'ve left everything as it is.', 'Pas de souci — je n\'ai rien changé.');
        reply = { text: answer };
        if (input.generateReply !== false) onChunk?.(answer);
      } else if (!reply && pendingAtStart && pendingAtStart.kind !== 'clarification' && isAffirmation(text)) {
        reasons.push('fast_path:pending_confirmed');
        consumedPending = true;
        continuing = true;
        classification = {
          ...fastPathIntent(pendingAtStart.intent, state.language || 'en', 'The student accepted the pending offer.', 'state'),
          explicitActionRequested: true
        };
        primary = { intent: pendingAtStart.intent, explicit: true, entities: pendingAtStart.entities };
      }

      // ---- Intent detection -------------------------------------------------------------
      if (!reply && !primary) {
        classification = await trace.time('intent_classification', () =>
          this.intentAgent.classify(input.userId, text, ctx, trace, input.signal));
        if (classification.source === 'fast_path') reasons.push('triage:classifier_skipped');
        if (classification.source === 'heuristic') reasons.push('classifier:deterministic_fallback');

        let intent = classification.intent;
        let entities: IntentEntities = classification.entities;
        let explicit = classification.explicitActionRequested;

        if (pendingAtStart && pendingOfferOpen && acceptedOffer &&
            (classification.intent === pendingAtStart.intent || CONVERSATIONAL.has(classification.intent) || classification.continuesPending)) {
          // "Yes, but at 7 instead": the stored offer is accepted with adjustments.
          continuing = true;
          consumedPending = true;
          intent = pendingAtStart.intent;
          entities = mergeEntities(pendingAtStart.entities, classification.entities);
          explicit = true;
          reasons.push('pending:offer_accepted_with_changes');
        } else if (pendingAtStart && classification.continuesPending) {
          // The message answers Xena's question: fold the new details into the open request.
          continuing = true;
          consumedPending = true;
          intent = pendingAtStart.intent;
          entities = mergeEntities(pendingAtStart.entities, classification.entities);
          explicit = pendingAtStart.kind === 'clarification' ? true : (explicit || /^\s*(?:yes|yeah|yep|sure|ok|okay|oui|d'accord)\b/i.test(text));
          reasons.push('pending:continued');
        } else if (pendingAtStart && !CONVERSATIONAL.has(intent)) {
          // A new request takes over. An unfinished one is not thrown away: it is parked on
          // its topic thread and comes back if the student returns to it.
          consumedPending = true;
          if (pendingAtStart.kind === 'clarification') parkPending = pendingAtStart;
          reasons.push('pending:superseded_by_new_request');
        } else if (pendingAtStart && pendingAtStart.kind !== 'clarification') {
          // An offer is only open for the very next message. If the student moved on, it
          // lapses — a "yes" several turns later must never execute a forgotten offer.
          consumedPending = true;
          reasons.push('pending:offer_lapsed');
        }
        primary = { intent, explicit, entities };
        if (acceptedOffer) reasons.push('context:reply_to_offer_made_in_conversation');
      }
      // Whatever the student answered, the conversational offer is now spent.
      state.open_question = null;

      const lang: TemplateLang = templateLang(classification.language || state.language);
      let offer: { description: string; question: string } | undefined;
      let pendingNext: PendingAction | null | undefined;

      // ---- Topic threads (digressions, returns) ------------------------------------------
      let resumedTopic: TopicThread | undefined;
      if (!reply) {
        const topicUpdate = topicTracker.update(state, { text, classification, turn: turnNumber, parkPending });
        if (topicUpdate.shift !== 'continue') reasons.push(`topic:${topicUpdate.shift}`);
        resumedTopic = topicUpdate.resumed;
        if (topicUpdate.resumedPending && primary && CONVERSATIONAL.has(primary.intent)) {
          // "Back to my reminder": the unfinished request returns with its open question.
          const restored = topicUpdate.resumedPending;
          pendingNext = restored;
          effectiveIntent = 'clarification_required';
          agentName = INTENT_TO_AGENT[restored.intent];
          gateDecision = 'needs_clarification';
          reasons.push('pending:restored_from_topic');
          const answer = L(lang, `Sure, back to that. ${restored.question}`, `D'accord, on y revient. ${restored.question}`);
          reply = { text: answer };
          if (input.generateReply !== false) onChunk?.(answer);
        }
      }

      // ---- Complexity (drives model selection) -------------------------------------------
      complexity = assessComplexity(text, classification, state, Boolean(resumedTopic));
      // Planning treats level 3+ as needing the advanced-reasoning model.
      const planningComplexity: IntentResult['complexity'] = complexity.level >= 3 ? 'complex' : classification.complexity;

      // ---- Authorization + delegation -----------------------------------------------------
      const actions: ActionRequest[] = [];
      if (primary && !CONVERSATIONAL.has(primary.intent)) actions.push(primary);
      if (!continuing) actions.push(...classification.additionalActions.filter(a => !CONVERSATIONAL.has(a.intent)));

      if (!reply && actions.length > 0) {
        effectiveIntent = actions[0].intent;
        agentName = INTENT_TO_AGENT[actions[0].intent];
        const agentStart = Date.now();

        for (let index = 0; index < actions.length; index++) {
          const action = actions[index];
          const verdict = authorizeAction({ action, classification, text, continuing, acceptedOffer, refinesLastRecord });
          if (index === 0) gateDecision = verdict.decision;
          reasons.push(verdict.rule);

          if (verdict.decision === 'blocked_not_explicit' || verdict.decision === 'blocked_low_confidence') {
            // Nothing runs. Xena asks; the request waits as a pending offer.
            const described = this.describeOffer(action, ctx, lang);
            const pending = buildPending({
              kind: verdict.decision === 'blocked_low_confidence' ? 'confirmation' : 'offer',
              intent: action.intent,
              entities: action.entities,
              question: described.question
            });
            results.push({
              agent: INTENT_TO_AGENT[action.intent], intent: action.intent, outcome: 'offered',
              toolResults: [], summary: described.question, question: described.question, pending
            });
            if (!offer) offer = described;
            continue;
          }

          const agent = INTENT_TO_AGENT[action.intent];
          const toolCtx: ToolContext = {
            userId: input.userId,
            conversationId: conversation.id,
            requestId: trace.requestId,
            agent,
            timezone: ctx.timezone,
            now: ctx.now,
            trace
          };
          const result = await this.runAgentUnderContract(agent, {
            userId: input.userId,
            text,
            action,
            ctx,
            toolCtx,
            tools: this.tools,
            lang,
            channel: input.channel,
            pending: continuing && index === 0 ? pendingAtStart : null,
            variant: turnNumber
          }, trace, planningComplexity, input.signal);
          results.push(result);
          if (result.outcome === 'needs_clarification' && index === 0) gateDecision = 'needs_clarification';
        }

        const toolMs = trace.toolCalls.reduce((sum, call) => sum + call.latency_ms, 0);
        trace.addStage('tool_execution', toolMs);
        trace.addStage('agent_execution', Math.max(0, Date.now() - agentStart - toolMs));

        // ---- Conversation state ----------------------------------------------------------
        for (const result of results) {
          for (const toolResult of result.toolResults) {
            if (!toolResult.ok || !toolResult.recordId || !toolResult.recordKind) continue;
            if (toolResult.tool.startsWith('delete_')) forgetRecord(state, toolResult.recordKind, toolResult.recordId);
            else if (!toolResult.tool.startsWith('list_') && !toolResult.tool.startsWith('search_')) {
              rememberRecord(state, toolResult.recordKind, toolResult.recordId, turnNumber);
            }
          }
          if (result.pending) pendingNext = result.pending;
        }
        if (results.some(r => r.outcome === 'failed')) status = 'degraded';
      }

      if (pendingNext !== undefined) state.pending = pendingNext;
      else if (consumedPending) state.pending = null;
      state.language = classification.language || state.language;
      state.turn_count = turnNumber;

      // What the discussion is about now: named records just handled, subject codes, dates.
      topicTracker.trackFocus(state, {
        text, classification, turn: turnNumber,
        recordTitles: results.flatMap(r => r.toolResults)
          .map(t => t.ok ? (t.data?.reminder?.title || t.data?.event?.title || t.data?.item?.title) : undefined)
          .filter((title): title is string => typeof title === 'string')
      });

      // ---- Response generation ----------------------------------------------------------
      const wantsReply = input.generateReply !== false;
      if (reply) {
        replyText = reply.text;
      } else if (results.length === 0) {
        // Pure conversation.
        agentName = 'conversation';
        effectiveIntent = classification.intent;
        if (classification.intent === 'clarification_required' && classification.clarificationQuestion) {
          replyText = classification.clarificationQuestion;
          if (wantsReply) onChunk?.(replyText);
        } else if (wantsReply) {
          const answer = await trace.time('response_generation', () => this.conversationAgent.respond({
            userId: input.userId, text, ctx, intent: classification, channel: input.channel,
            onChunk, trace, signal: input.signal, resumedTopic, complexity
          }));
          replyText = answer.text;
          if (answer.degraded) status = 'degraded';
          if (answer.task) reasons.push(`route:${answer.task}`);
          // If Xena just offered to do something, the student's next message is read as a
          // reply to that offer (and only the next one).
          const offered = answer.usedModel ? detectOfferInReply(replyText) : null;
          if (offered) state.open_question = { type: 'offer', text: offered, turn: state.turn_count };
        }
      } else if (results.length === 1 && results[0].outcome === 'offered' && offer && gateDecision === 'blocked_not_explicit' && wantsReply) {
        // Xena noticed something it could do but was not asked: answer naturally, then ask.
        const answer = await trace.time('response_generation', () => this.conversationAgent.respond({
          userId: input.userId, text, ctx, intent: classification, channel: input.channel,
          onChunk, trace, signal: input.signal, offer, complexity
        }));
        replyText = answer.text;
        if (answer.degraded) status = 'degraded';
      } else if (wantsReply) {
        const composed = await trace.time('response_generation', () => this.responseAgent.compose({
          results, userText: text, language: classification.language, channel: input.channel,
          onChunk, trace, signal: input.signal,
          // Latency budget: when the turn has already used most of its time, the verified
          // summary is sent as-is rather than spending another model call on phrasing.
          overBudget: Date.now() - trace.startedAt > config.turnBudgetMs * 0.6,
          variant: turnNumber
        }));
        replyText = composed.text;
      } else {
        replyText = this.responseAgent.deterministic(results, input.channel);
      }
    } catch (err: any) {
      // Nothing above may leave the student without an honest answer.
      console.error('[ORCHESTRATOR] turn failed:', err);
      status = 'error';
      reasons.push(`error:${err?.name || 'unknown'}`);
      const lang = templateLang(classification.language);
      const completed = results.filter(r => r.outcome === 'completed');
      replyText = completed.length > 0
        ? this.responseAgent.deterministic(completed, input.channel)
        : L(lang,
            'Something went wrong on my side and I couldn\'t finish that. Nothing was changed — please try again.',
            'Un problème est survenu de mon côté et je n\'ai pas pu terminer. Rien n\'a été modifié — réessaie, s\'il te plaît.');
      if (input.generateReply !== false) onChunk?.(replyText);
    }

    // ---- Persistence + continuity ---------------------------------------------------------
    let assistantMessage: any = null;
    try {
      // Conversation state and Xena's reply are stored together, in one write.
      dbService.batch(() => {
        if (ctx) conversationStateStore.save(ctx.state);
        if (replyText.trim() && input.generateReply !== false) {
          assistantMessage = dbService.createMessage(conversation.id, { sender: 'assistant', text: replyText.trim(), type: messageType });
        }
      });
    } catch (err) {
      console.error('[ORCHESTRATOR] failed to persist turn:', err);
      status = 'error';
    }

    trace.decision = {
      intent: effectiveIntent,
      confidence: classification.confidence,
      explicit_action_requested: classification.explicitActionRequested,
      classifier: classification.source,
      agent: agentName,
      gate: gateDecision,
      complexity: classification.complexity,
      complexity_level: complexity.level,
      complexity_signals: complexity.signals,
      language: classification.language,
      reasons: [...reasons, ...trace.notes]
    };
    trace.finish(status, status === 'error' ? 'turn_failed' : undefined);

    if (status !== 'error') this.memoryAgent.afterTurn(input.userId, conversation.id, text, effectiveIntent);

    const legacyActionResults: LegacyActionResult[] = results.map(r => r.legacy).filter((l): l is LegacyActionResult => Boolean(l));
    return {
      requestId: trace.requestId,
      conversationId: conversation.id,
      userMessage,
      assistantMessage,
      replyText: replyText.trim(),
      intent: classification,
      agent: agentName,
      agentResults: results,
      legacyIntent: {
        intent: LEGACY_INTENT[effectiveIntent],
        intents: [...new Set(results.map(r => LEGACY_INTENT[r.intent]))],
        explanation: classification.reasoningSummary,
        xena: {
          intent: effectiveIntent,
          confidence: classification.confidence,
          explicit_action_requested: classification.explicitActionRequested,
          agent: agentName,
          gate: gateDecision,
          request_id: trace.requestId
        }
      },
      legacyActionResults,
      status
    };
  }
}
