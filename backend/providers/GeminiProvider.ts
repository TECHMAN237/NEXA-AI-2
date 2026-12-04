import { GoogleGenAI, ThinkingLevel, ApiError } from '@google/genai';
import { z } from 'zod';
import { createDeadline } from './abort.js';
import { ProviderError, classifyHttpStatus } from './errors.js';
import type {
  ChatMessage, GenerateRequest, GenerateResult, ModelProvider, StructuredRequest, StructuredResult, TokenUsage
} from './types.js';

const PLACEHOLDER_KEYS = new Set(['', 'MY_GEMINI_API_KEY']);

function readApiKey(): string {
  return (process.env.GEMINI_API_KEY || '').trim();
}

function toContents(messages: ChatMessage[]) {
  return messages.map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));
}

function toUsage(meta: any): TokenUsage {
  if (!meta) return {};
  const output = (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0);
  return {
    inputTokens: meta.promptTokenCount,
    outputTokens: meta.candidatesTokenCount === undefined && meta.thoughtsTokenCount === undefined ? undefined : output,
    cachedInputTokens: meta.cachedContentTokenCount
  };
}

function parseRetryDelayMs(err: any): number | undefined {
  const text = typeof err?.message === 'string' ? err.message : '';
  const match = text.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/) || text.match(/retry in (\d+(?:\.\d+)?)s/i);
  if (!match) return undefined;
  const seconds = Number.parseFloat(match[1]);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

/**
 * Google Gemini adapter (Gemini Developer API via @google/genai).
 * Used for the fast, high-volume tasks: intent classification, entity extraction,
 * everyday conversation, summarisation and response phrasing.
 */
export class GeminiProvider implements ModelProvider {
  readonly name = 'gemini';
  private client: GoogleGenAI | null = null;
  private clientKey = '';

  isConfigured(): boolean {
    return !PLACEHOLDER_KEYS.has(readApiKey());
  }

  private getClient(model: string): GoogleGenAI {
    const key = readApiKey();
    if (PLACEHOLDER_KEYS.has(key)) {
      throw new ProviderError({ kind: 'not_configured', provider: this.name, model, message: 'GEMINI_API_KEY is not set' });
    }
    if (!this.client || this.clientKey !== key) {
      // Same client options as the existing voice/STT pipeline in backend/server/gemini.ts.
      this.client = new GoogleGenAI({ apiKey: key, httpOptions: { headers: { 'User-Agent': 'aistudio-build' } } });
      this.clientKey = key;
    }
    return this.client;
  }

  private baseConfig(request: GenerateRequest, signal: AbortSignal): Record<string, unknown> {
    const config: Record<string, unknown> = {
      maxOutputTokens: request.maxOutputTokens,
      abortSignal: signal
    };
    if (request.system) config.systemInstruction = request.system;
    if (request.effort === 'low') config.thinkingConfig = { thinkingLevel: ThinkingLevel.LOW };
    return config;
  }

  private toProviderError(err: unknown, model: string, timedOut: boolean): ProviderError {
    if (err instanceof ProviderError) return err;
    const anyErr = err as any;
    const message = typeof anyErr?.message === 'string' ? anyErr.message : String(err);
    if (timedOut) {
      return new ProviderError({ kind: 'timeout', provider: this.name, model, message: 'Gemini request timed out', cause: err });
    }
    if (anyErr?.name === 'AbortError') {
      return new ProviderError({ kind: 'aborted', provider: this.name, model, message: 'Gemini request aborted', cause: err });
    }
    const status = err instanceof ApiError ? err.status : (typeof anyErr?.status === 'number' ? anyErr.status : undefined);
    return new ProviderError({
      kind: classifyHttpStatus(status, message),
      provider: this.name,
      model,
      status,
      retryAfterMs: parseRetryDelayMs(anyErr),
      message: message.slice(0, 400),
      cause: err
    });
  }

  async generateText(request: GenerateRequest): Promise<GenerateResult> {
    const client = this.getClient(request.model);
    const deadline = createDeadline(request.timeoutMs, request.signal);
    try {
      const response = await client.models.generateContent({
        model: request.model,
        contents: toContents(request.messages),
        config: this.baseConfig(request, deadline.signal)
      });
      const text = (response.text || '').trim();
      if (!text) {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: 'Gemini returned an empty response' });
      }
      return {
        text,
        usage: toUsage(response.usageMetadata),
        provider: this.name,
        model: request.model,
        finishReason: response.candidates?.[0]?.finishReason
      };
    } catch (err) {
      throw this.toProviderError(err, request.model, deadline.timedOut());
    } finally {
      deadline.dispose();
    }
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const client = this.getClient(request.model);
    const deadline = createDeadline(request.timeoutMs, request.signal);
    try {
      const response = await client.models.generateContent({
        model: request.model,
        contents: toContents(request.messages),
        config: {
          ...this.baseConfig(request, deadline.signal),
          responseMimeType: 'application/json',
          responseJsonSchema: z.toJSONSchema(request.schema)
        }
      });

      const raw = (response.text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: `Gemini returned non-JSON output for ${request.schemaName}` });
      }
      const parsed = request.schema.safeParse(json);
      if (!parsed.success) {
        throw new ProviderError({
          kind: 'invalid_output',
          provider: this.name,
          model: request.model,
          message: `Gemini output failed ${request.schemaName} validation: ${parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`
        });
      }
      return { data: parsed.data, usage: toUsage(response.usageMetadata), provider: this.name, model: request.model };
    } catch (err) {
      throw this.toProviderError(err, request.model, deadline.timedOut());
    } finally {
      deadline.dispose();
    }
  }

  async streamText(request: GenerateRequest, onChunk: (chunk: string) => void): Promise<GenerateResult> {
    const client = this.getClient(request.model);
    const deadline = createDeadline(request.timeoutMs, request.signal);
    try {
      const stream = await client.models.generateContentStream({
        model: request.model,
        contents: toContents(request.messages),
        config: this.baseConfig(request, deadline.signal)
      });
      let text = '';
      let usage: TokenUsage = {};
      let finishReason: string | undefined;
      for await (const chunk of stream) {
        const piece = chunk.text;
        if (piece) {
          text += piece;
          onChunk(piece);
        }
        if (chunk.usageMetadata) usage = toUsage(chunk.usageMetadata);
        finishReason = chunk.candidates?.[0]?.finishReason || finishReason;
      }
      if (!text.trim()) {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: 'Gemini stream produced no text' });
      }
      return { text, usage, provider: this.name, model: request.model, finishReason };
    } catch (err) {
      throw this.toProviderError(err, request.model, deadline.timedOut());
    } finally {
      deadline.dispose();
    }
  }

  async listModels(): Promise<string[]> {
    const client = this.getClient('models.list');
    const names: string[] = [];
    try {
      const pager = await client.models.list();
      for await (const model of pager) {
        if (model.name) names.push(model.name.replace(/^models\//, ''));
      }
    } catch (err) {
      throw this.toProviderError(err, 'models.list', false);
    }
    return names;
  }
}
