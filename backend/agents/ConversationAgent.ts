import { AllModelsFailedError, ModelRouter } from '../orchestration/ModelRouter.js';
import type { ModelTask } from '../providers/modelConfig.js';
import type { IntentResult } from '../orchestration/types.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import {
  TurnContext, UNTRUSTED_DATA_RULE, buildStudentContext, wrapUntrusted
} from '../memory/ContextManager.js';
import { buildXenaSystemPrompt } from '../server/XenaIdentity.js';
import { generateConversationalResponse, isSimpleGreeting } from '../server/gemini.js';
import { PersonalContextEngine } from '../services/PersonalContextEngine.js';
import { claimsCompletedAction, honestyCorrection } from './truthGuard.js';
import { templateLang } from './language.js';

/**
 * Conversation Agent — natural, context-aware conversation.
 *
 * It has no tools and no write access. It can talk about the student's records, and it
 * can offer to act, but it cannot create or change anything; the truth guard corrects any
 * reply that claims otherwise.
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
}

export interface ConversationReply {
  text: string;
  usedModel: boolean;
  degraded: boolean;
  task?: ModelTask;
}

function conversationRules(ctx: TurnContext, channel: 'chat' | 'voice'): string {
  return `ORCHESTRATION RULES FOR THIS REPLY
- In this reply you cannot create, change or delete reminders, events, plans or Vault notes, and nothing has been saved or changed during this turn. Never say or imply that you did. If the student seems to want one of those things done, ask whether they would like you to do it.
- This is an ongoing conversation. Do not greet again, do not reintroduce yourself, and do not repeat what you already said.
- Follow the thread: use the earlier messages to understand "it", "that", follow-up questions and corrections.
- Do not treat every message as a command. If the student is simply sharing or thinking aloud, respond like an attentive companion; one short, relevant follow-up question is welcome.
- Ask for clarification only when you genuinely cannot answer without it.
- Reply in the language of the student's latest message.
- The student's saved data is in <student_records>. Use it when it is relevant. If something is not there, say you don't have it — never make up reminders, events, grades, exams or personal facts. Any block starting with "[UNIFIED PERSONAL CONTEXT]" refers to that same data.
- ${UNTRUSTED_DATA_RULE}
${channel === 'voice' ? '- You are being spoken aloud: plain sentences, no Markdown, no lists.' : ''}
Current date and time for the student: ${ctx.now.weekday} ${ctx.now.date}, ${ctx.now.time} (${ctx.timezone}).`;
}

function pickTask(text: string, intent: IntentResult): ModelTask {
  if (intent.complexity === 'complex' && intent.intent === 'general_question') return 'complex_reasoning';
  const words = text.trim().split(/\s+/).length;
  if (words <= 6 && intent.intent === 'conversation' && intent.complexity === 'simple') return 'simple_conversation';
  return 'conversation';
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

  async respond(request: ConversationRequest): Promise<ConversationReply> {
    const { ctx, channel } = request;
    const task = pickTask(request.text, request.intent);

    if (!this.router.hasModelFor(task)) {
      const text = this.localReply(request);
      request.onChunk?.(text);
      return { text, usedModel: false, degraded: false, task };
    }

    const systemParts = [
      buildXenaSystemPrompt(channel === 'voice' ? 'conversational_voice' : 'full_chat'),
      conversationRules(ctx, channel)
    ];
    if (request.offer) {
      systemParts.push(
        `NOTE FOR THIS REPLY: the student mentioned something that could be saved (${request.offer.description}) but did not ask you to save it. Nothing has been saved. Respond naturally to what they said, then ask whether they would like you to do it.`
      );
    }
    if (ctx.summary) systemParts.push(wrapUntrusted('conversation_summary', ctx.summary));
    const records = buildStudentContext(request.userId, request.text, ctx, { organizer: 'auto', study: 'auto', memories: true, vault: true });
    if (records) systemParts.push(wrapUntrusted('student_records', records));

    const modelRequest = {
      system: systemParts.join('\n\n'),
      messages: [...ctx.history, { role: 'user' as const, content: request.text }],
      signal: request.signal
    };

    try {
      const result = request.onChunk
        ? await this.router.streamText(task, modelRequest, request.onChunk, { trace: request.trace })
        : await this.router.generateText(task, modelRequest, { trace: request.trace });

      let text = result.text.trim();
      if (claimsCompletedAction(text)) {
        // Nothing was written this turn, so any such claim is false: correct it in the same reply.
        const correction = honestyCorrection(request.intent.language);
        request.trace.note('truth_guard:conversation_claim_corrected');
        request.onChunk?.(`\n\n${correction}`);
        text = `${text}\n\n${correction}`;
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
