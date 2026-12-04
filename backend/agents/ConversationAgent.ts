import { AllModelsFailedError, ModelRouter } from '../orchestration/ModelRouter.js';
import type { ModelTask } from '../providers/modelConfig.js';
import type { IntentResult, TopicThread } from '../orchestration/types.js';
import { assessComplexity, ComplexityAssessment, conversationTaskFor } from '../orchestration/complexity.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import {
  TurnContext, UNTRUSTED_DATA_RULE, buildStudentContext, wrapUntrusted
} from '../memory/ContextManager.js';
import { topicTracker } from '../memory/TopicTracker.js';
import { retrieveHistoricalContext } from '../memory/HistoricalRetrieval.js';
import { buildXenaSystemPrompt } from '../server/XenaIdentity.js';
import { generateConversationalResponse, isSimpleGreeting } from '../server/gemini.js';
import { PersonalContextEngine } from '../services/PersonalContextEngine.js';
import { claimsCompletedAction, honestyCorrection, stripCompletedActionClaims } from './truthGuard.js';
import { templateLang } from './language.js';

/**
 * Conversation Agent — natural, context-aware conversation.
 *
 * It understands the message as part of the conversation: the active topic, what the
 * discussion is about, what was said before the visible window, and how the student seems
 * to feel. It has no tools and no write access. It can talk about the student's records
 * and it can offer to act, but it cannot create or change anything; the truth guard
 * corrects any reply that claims otherwise.
 */

export interface ConversationRequest {
  userId: string;
  text: string;
  ctx: TurnContext;
  intent: IntentResult;
  channel: 'chat' | 'voice';
  onChunk?: (chunk: string) => void;
  trace: RequestTrace;
  signal?: AbortSignal;
  /** Set when Xena should ask whether the student wants an action it noticed but was not asked for. */
  offer?: { description: string; question: string };
  /** Set when the student is coming back to an earlier thread of the conversation. */
  resumedTopic?: TopicThread;
  complexity?: ComplexityAssessment;
}

export interface ConversationReply {
  text: string;
  usedModel: boolean;
  degraded: boolean;
  task?: ModelTask;
}

const VOICE_STYLE = `- You are being spoken aloud: one to three plain sentences, no Markdown, no lists, no symbols.`;
const CHAT_STYLE = `- Plain prose by default. Use a short list or headings only when the content really is a list or a structured explanation.`;

function conversationStyle(channel: 'chat' | 'voice'): string {
  return `HOW XENA TALKS
- You are a knowledgeable companion for a student: warm, attentive and clear, never stiff or salesy.
- Match the length to the need. A simple question gets a direct answer. Small talk gets a short, natural reply. Detail and structure are for questions that call for them.
- Continue the thread instead of restarting it. If the student says they are worried about their mathematics exam, ask what exactly worries them — the concepts, the exercises, or finding time — rather than offering generic help.
- No filler openers ("Sure!", "Of course!", "Certainly!", "Great question!"), no repeating the student's message back to them, no re-introducing yourself, no greeting again mid-conversation.
- Do not repeat an explanation you already gave. If they ask for clarification, explain only the part that was unclear.
- If you realise you misunderstood something, say so in a few words, correct it, and carry on.
- Let how the student seems to feel — stressed, confused, frustrated, excited, relieved — shape your tone. Do not name or analyse their emotions, do not diagnose anything, and do not claim feelings of your own.
- Say plainly when you do not know or have no record of something. Never invent a fact to keep the conversation smooth.
- Reply in the language the student is using right now. If they mix French and English, follow their mix and keep technical terms the way they say them.
${channel === 'voice' ? VOICE_STYLE : CHAT_STYLE}`;
}

function orchestrationRules(ctx: TurnContext): string {
  return `WHAT YOU CAN AND CANNOT DO IN THIS REPLY
- You cannot create, change or delete reminders, events, plans or Vault notes here, and nothing has been saved or changed during this turn. Never say or imply that you did.
- If the student seems to want one of those things done, ask whether they would like you to do it — one clear question. If they are only thinking aloud or sharing, just respond; do not push an action on them.
- Read every message in the light of the conversation so far: "it", "that", "the second one", or a short answer such as a subject name refer to what was just being discussed.
- Ask for clarification only when you genuinely cannot answer without it, and ask one thing at a time.
- The student's saved data is in <student_records>. Use it when it is relevant. If something is not there, say you do not have it — never make up reminders, events, grades, exams or personal facts. Any block starting with "[UNIFIED PERSONAL CONTEXT]" refers to that same data.
- ${UNTRUSTED_DATA_RULE}
Current date and time for the student: ${ctx.now.weekday} ${ctx.now.date}, ${ctx.now.time} (${ctx.timezone}).`;
}

const TONE_SIGNALS: Array<[RegExp, string]> = [
  [/\b(?:stress(?:ed|ful)?|overwhelm(?:ed|ing)|anxious|worried|panick?(?:ing)?|scared|nervous|can'?t cope|too much|stress[ée]e?|angoiss[ée]e?|inqui[èe]te?|d[ée]bord[ée]e?|j'ai peur)\b/i, 'under pressure or worried'],
  [/\b(?:confus(?:ed|ing)|don'?t (?:understand|get it)|lost|no idea|makes no sense|je ne comprends pas|perdue?|aucune id[ée]e|je comprends rien)\b/i, 'confused about something'],
  [/\b(?:frustrat(?:ed|ing)|annoy(?:ed|ing)|fed up|sick of|hate this|give up|this is impossible|[ée]nerv[ée]e?|j'en ai marre|[çc]a m'[ée]nerve|j'abandonne)\b/i, 'frustrated'],
  [/\b(?:excited|can'?t wait|so happy|thrilled|finally|i (?:passed|did it|got in)|trop content|j'ai r[ée]ussi|h[âa]te|g[ée]nial)\b|!{2,}/i, 'pleased or excited'],
  [/\b(?:tired|exhausted|burn(?:t|ed) out|no energy|fatigu[ée]e?|[ée]puis[ée]e?|crev[ée]e?)\b/i, 'tired']
];

/** A light, non-diagnostic reading of how the student's message sounds. */
export function detectTone(text: string): string | undefined {
  return TONE_SIGNALS.find(([pattern]) => pattern.test(text))?.[1];
}

export class ConversationAgent {
  readonly name = 'conversation' as const;

  constructor(private router: ModelRouter) {}

  private localReply(request: ConversationRequest): string {
    if (request.offer) return request.offer.question;
    if (isSimpleGreeting(request.text)) {
      return generateConversationalResponse(request.text, request.ctx.profile.firstName);
    }
    // Existing model-free responder, grounded on the student's stored data.
    const payload = PersonalContextEngine.assemblePersonalContext(request.userId, request.text);
    return PersonalContextEngine.generateGroundedLocalResponse(request.text, payload);
  }

  /** Builds the system prompt: identity, style, rules, then only the context this message needs. */
  buildSystemPrompt(request: ConversationRequest): string {
    const { ctx, channel } = request;
    const parts = [
      buildXenaSystemPrompt(channel === 'voice' ? 'conversational_voice' : 'full_chat'),
      conversationStyle(channel),
      orchestrationRules(ctx)
    ];

    // Layer B — active conversation context. Topic labels, notes and focus values are words
    // the student wrote earlier (or titles of their records): like every other stored text,
    // they go inside a delimited block and are never part of the instructions themselves.
    const threads = topicTracker.describe(ctx.state);
    if (threads.length) parts.push(`WHERE THE CONVERSATION STANDS\n${wrapUntrusted('conversation_state', threads.join('\n'))}`);

    const tone = detectTone(request.text);
    if (tone) parts.push(`The student's message suggests they may be ${tone}. Let that inform your tone; do not mention it.`);

    if (request.resumedTopic) {
      const notes = request.resumedTopic.notes.length
        ? `\nWhat they said about it before:\n${request.resumedTopic.notes.map(n => `- ${n}`).join('\n')}`
        : '';
      parts.push('The student is returning to a topic discussed earlier, described in the block below. Pick it up from where it was left. Do not ask them to repeat what they already told you.\n' +
        wrapUntrusted('conversation_state', `The student is coming back to an earlier topic: "${request.resumedTopic.label}".${notes}`));
    }

    if (request.offer) {
      parts.push('NOTE FOR THIS REPLY: the student mentioned something that could be saved (described in the block below) but did not ask you to save it. Nothing has been saved. Respond naturally to what they said, then ask whether they would like you to do it.\n' +
        wrapUntrusted('conversation_state', request.offer.description));
    }

    // Layer C — rolling summary of what fell out of the window.
    if (ctx.summary) parts.push(wrapUntrusted('conversation_summary', ctx.summary));

    // Layers D + E — persistent student context and structured records, relevance-filtered.
    const records = buildStudentContext(request.userId, request.text, ctx, { organizer: 'auto', study: 'auto', memories: true, vault: true });

    // Layer F — things the student said earlier that bear on this message.
    const earlier = retrieveHistoricalContext({
      userId: request.userId,
      conversationId: ctx.conversation.id,
      query: request.text,
      windowMessageIds: new Set(ctx.historyMessages.map(m => m.id)),
      activeTopic: topicTracker.active(ctx.state)?.label
    });
    const earlierBlock = earlier.length
      ? `\n\nEARLIER STATEMENTS BY THE STUDENT THAT MAY BE RELEVANT\n${earlier.map(s => `- (${s.date}${s.sameConversation ? '' : ', previous conversation'}) ${s.text}`).join('\n')}`
      : '';
    if (records || earlierBlock) parts.push(wrapUntrusted('student_records', `${records}${earlierBlock}`.trim()));

    return parts.join('\n\n');
  }

  async respond(request: ConversationRequest): Promise<ConversationReply> {
    const complexity = request.complexity
      || assessComplexity(request.text, request.intent, request.ctx.state, Boolean(request.resumedTopic));
    const task = conversationTaskFor(complexity.level, request.intent, request.text);

    if (!this.router.hasModelFor(task)) {
      const text = this.localReply(request);
      request.onChunk?.(text);
      return { text, usedModel: false, degraded: false, task };
    }

    const modelRequest = {
      system: this.buildSystemPrompt(request),
      messages: [...request.ctx.history, { role: 'user' as const, content: request.text }],
      signal: request.signal
    };

    try {
      const result = request.onChunk
        ? await this.router.streamText(task, modelRequest, request.onChunk, { trace: request.trace })
        : await this.router.generateText(task, modelRequest, { trace: request.trace });

      let text = result.text.trim();
      if (claimsCompletedAction(text)) {
        // Nothing was written this turn, so any such claim is false.
        if (request.onChunk) {
          // Already streamed to the student: it cannot be unsaid, so it is corrected at once.
          const correction = honestyCorrection(request.intent.language);
          request.trace.note('truth_guard:conversation_claim_corrected');
          request.onChunk(`\n\n${correction}`);
          text = `${text}\n\n${correction}`;
        } else {
          // Not shown yet: the false sentence is removed and never reaches the student.
          const kept = stripCompletedActionClaims(text);
          request.trace.note('truth_guard:conversation_claim_removed');
          text = kept && !claimsCompletedAction(kept)
            ? `${kept}\n\n${honestyCorrection(request.intent.language)}`
            : honestyCorrection(request.intent.language, true);
        }
      }
      return { text, usedModel: true, degraded: false, task };
    } catch (err) {
      if (err instanceof AllModelsFailedError) {
        const lang = templateLang(request.intent.language);
        const needsData = PersonalContextEngine.classifyContextNeeds(request.text) !== 'GENERAL';
        const text = request.offer
          ? request.offer.question
          : needsData
            ? this.localReply(request)
            : lang === 'fr'
              ? 'Je n\'arrive pas à joindre mon modèle de langage pour le moment, donc je ne peux pas te répondre correctement. Ton message est bien enregistré — réessaie dans un instant.'
              : 'I can\'t reach my language model right now, so I can\'t answer that properly. Your message is saved — please try again in a moment.';
        request.onChunk?.(text);
        return { text, usedModel: false, degraded: true, task };
      }
      throw err;
    }
  }
}
