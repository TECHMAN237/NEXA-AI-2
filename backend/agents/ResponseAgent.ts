import { getAIConfig } from '../providers/modelConfig.js';
import { AllModelsFailedError, ModelRouter } from '../orchestration/ModelRouter.js';
import type { AgentResult } from '../orchestration/types.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from '../memory/ContextManager.js';
import { claimsCompletedAction } from './truthGuard.js';
import { hasTemplatesFor } from './language.js';

/**
 * Response Generation Agent — turns verified execution results into Xena's reply.
 *
 * Every agent result carries a deterministic summary built only from what a backend tool
 * confirmed. That summary is the floor: it is used as-is for simple outcomes, and it is
 * what the student gets whenever a model is unavailable or its phrasing fails the truth
 * check. A model is used only where it adds something — synthesis over several results,
 * analysis of retrieved data, or a language the templates do not cover.
 */

const RESPONSE_SYSTEM_PROMPT = `You are the Response Generation Agent of Xena, an AI companion for students. Write Xena's reply to the student using ONLY the verified results provided.

Rules:
- State exactly what the results say happened. An outcome of "completed" was confirmed by the backend; anything else was NOT done.
- Never say something was created, saved, changed or deleted unless its outcome is "completed". If an outcome is "failed" or "not_found", say so plainly and kindly.
- Keep every title, date and time exactly as given. Do not add details, records, advice about data you were not given, or guesses.
- If a result contains a "question", the reply must end by asking it.
- Do not mention agents, tools, models, JSON, intents or any internal step.
- Be warm and brief. No opening filler such as "Sure!" or "Of course!".
- Reply in the language of the student's message.
- ${UNTRUSTED_DATA_RULE}`;

export interface ResponseRequest {
  results: AgentResult[];
  userText: string;
  language: string;
  channel: 'chat' | 'voice';
  onChunk?: (chunk: string) => void;
  trace: RequestTrace;
  signal?: AbortSignal;
  /** True when the turn has used most of its latency budget: skip optional model phrasing. */
  overBudget?: boolean;
  /** Turn counter, kept for symmetry with agents that vary their wording. */
  variant?: number;
}

export class ResponseAgent {
  readonly name = 'response' as const;

  constructor(private router: ModelRouter) {}

  /** The always-truthful reply assembled from the agents' own summaries. */
  deterministic(results: AgentResult[], channel: 'chat' | 'voice'): string {
    return results.map(r => r.summary).filter(Boolean).join(channel === 'voice' ? ' ' : '\n\n').trim();
  }

  private shouldUseModel(request: ResponseRequest): boolean {
    const mode = getAIConfig().responseGeneration;
    if (mode === 'template') return false;
    if (!this.router.hasModelFor('response_generation')) return false;
    if (request.overBudget && hasTemplatesFor(request.language)) {
      request.trace.note('latency_budget:verified_summary_sent_without_model_phrasing');
      return false;
    }
    if (!hasTemplatesFor(request.language)) return true; // templates exist only in English and French
    if (mode === 'model') return true;
    if (request.channel === 'voice') return false; // spoken confirmations stay instant
    return request.results.length > 1 || request.results.some(r => r.synthesize);
  }

  async compose(request: ResponseRequest): Promise<{ text: string; usedModel: boolean }> {
    const fallback = this.deterministic(request.results, request.channel);
    if (!this.shouldUseModel(request)) {
      request.onChunk?.(fallback);
      return { text: fallback, usedModel: false };
    }

    const verified = request.results.map(r => ({
      operation: r.intent,
      outcome: r.outcome,
      facts: r.facts || {},
      reference_wording: r.summary,
      ...(r.question ? { question: r.question } : {})
    }));

    try {
      const result = await this.router.generateText('response_generation', {
        system: RESPONSE_SYSTEM_PROMPT + (request.channel === 'voice'
          ? '\n- This reply is spoken aloud: plain sentences only, no Markdown, no lists.'
          : '\n- Use short Markdown lists only when listing several items.'),
        messages: [{
          role: 'user',
          content: `Student's message:\n${JSON.stringify(request.userText)}\n\n${wrapUntrusted('verified_results', JSON.stringify(verified, null, 1))}\n\nWrite Xena's reply.`
        }],
        signal: request.signal
      }, { trace: request.trace });

      const text = result.text.trim();
      const somethingWasWritten = request.results.some(r => r.outcome === 'completed');
      if (!text || (!somethingWasWritten && claimsCompletedAction(text))) {
        request.trace.note('truth_guard:response_replaced_with_verified_summary');
        request.onChunk?.(fallback);
        return { text: fallback, usedModel: false };
      }
      request.onChunk?.(text);
      return { text, usedModel: true };
    } catch (err) {
      if (!(err instanceof AllModelsFailedError)) {
        console.warn('[RESPONSE_AGENT] phrasing failed, using verified summary:', (err as any)?.message || err);
      }
      request.onChunk?.(fallback);
      return { text: fallback, usedModel: false };
    }
  }
}
