import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { getAIConfig } from './modelConfig.js';
import { ProviderError, classifyHttpStatus } from './errors.js';
import type {
  GenerateRequest, GenerateResult, ModelProvider, StructuredRequest, StructuredResult, TokenUsage
} from './types.js';

const SERVER_FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Models whose safety classifiers can decline a request (stop_reason "refusal") and that
 * accept the server-side `fallbacks` parameter. For these the API re-runs a declined
 * request on a fallback model inside the same call, so the student is not left without an
 * answer. Disable with ANTHROPIC_SERVER_FALLBACKS=false.
 */
function supportsServerFallbacks(model: string): boolean {
  return /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/.test(model);
}

function toUsage(usage: any): TokenUsage {
  if (!usage) return {};
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (usage.input_tokens ?? 0) + cacheRead + cacheWrite,
    outputTokens: usage.output_tokens ?? undefined,
    cachedInputTokens: cacheRead || undefined
  };
}

function extractText(content: Array<{ type: string; text?: string }>): string {
  return content
    .filter(block => block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('')
    .trim();
}

/**
 * Anthropic Claude adapter (Messages API via the official SDK).
 * Used for complex reasoning (planning, hard ambiguity) and as the cross-provider fallback
 * when Gemini is unavailable.
 *
 * Notes that apply to current Claude models and shaped this adapter:
 *  - `temperature` / `top_p` / `top_k` are rejected, so none is sent.
 *  - Thinking is adaptive and cannot be configured with a token budget; depth is controlled
 *    with `output_config.effort`, which is always set explicitly.
 *  - Forced `tool_choice` is rejected, so JSON is obtained with structured outputs
 *    (`output_config.format`) rather than a forced tool call.
 *  - SDK-level retries are disabled: the model router owns retry and fallback policy.
 */
export class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';
  private client: Anthropic | null = null;

  isConfigured(): boolean {
    const hasKey = Boolean((process.env.ANTHROPIC_API_KEY || '').trim() || (process.env.ANTHROPIC_AUTH_TOKEN || '').trim());
    const hasFederation = Boolean(
      (process.env.ANTHROPIC_FEDERATION_RULE_ID || '').trim() &&
      (process.env.ANTHROPIC_ORGANIZATION_ID || '').trim() &&
      ((process.env.ANTHROPIC_IDENTITY_TOKEN_FILE || '').trim() || (process.env.ANTHROPIC_IDENTITY_TOKEN || '').trim())
    );
    return hasKey || hasFederation;
  }

  private getClient(model: string): Anthropic {
    if (!this.isConfigured()) {
      throw new ProviderError({ kind: 'not_configured', provider: this.name, model, message: 'ANTHROPIC_API_KEY is not set' });
    }
    if (!this.client) {
      // Credentials are resolved from the environment by the SDK; no key is passed in code.
      this.client = new Anthropic({ maxRetries: 0 });
    }
    return this.client;
  }

  private useFallbacks(model: string): boolean {
    return getAIConfig().anthropicServerFallbacks && supportsServerFallbacks(model);
  }

  private toProviderError(err: unknown, model: string): ProviderError {
    if (err instanceof ProviderError) return err;
    const message = err instanceof Error ? err.message : String(err);

    if (err instanceof Anthropic.APIUserAbortError) {
      return new ProviderError({ kind: 'aborted', provider: this.name, model, message: 'Claude request aborted', cause: err });
    }
    if (err instanceof Anthropic.APIConnectionTimeoutError) {
      return new ProviderError({ kind: 'timeout', provider: this.name, model, message: 'Claude request timed out', cause: err });
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return new ProviderError({ kind: 'network', provider: this.name, model, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.RateLimitError) {
      const retryAfter = Number.parseFloat(String(err.headers?.get?.('retry-after') ?? ''));
      return new ProviderError({
        kind: 'rate_limit', provider: this.name, model, status: 429,
        retryAfterMs: Number.isFinite(retryAfter) ? Math.round(retryAfter * 1000) : undefined,
        message: message.slice(0, 400), cause: err
      });
    }
    if (err instanceof Anthropic.OverloadedError || err instanceof Anthropic.ServiceUnavailableError) {
      return new ProviderError({ kind: 'overloaded', provider: this.name, model, status: err.status, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      return new ProviderError({ kind: 'auth', provider: this.name, model, status: err.status, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.NotFoundError) {
      return new ProviderError({ kind: 'model_not_found', provider: this.name, model, status: 404, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.PaymentRequiredError) {
      return new ProviderError({ kind: 'quota_exhausted', provider: this.name, model, status: 402, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.APIError) {
      const status = typeof err.status === 'number' ? err.status : undefined;
      return new ProviderError({ kind: classifyHttpStatus(status, message), provider: this.name, model, status, message: message.slice(0, 400), cause: err });
    }
    if (err instanceof Anthropic.CredentialsError) {
      return new ProviderError({ kind: 'not_configured', provider: this.name, model, message: message.slice(0, 400), cause: err });
    }
    return new ProviderError({ kind: classifyHttpStatus(undefined, message), provider: this.name, model, message: message.slice(0, 400), cause: err });
  }

  /** A refusal arrives as HTTP 200: it must be detected before the content is trusted. */
  private assertNotRefused(stopReason: string | null | undefined, model: string): void {
    if (stopReason === 'refusal') {
      throw new ProviderError({ kind: 'refusal', provider: this.name, model, message: 'Claude declined this request' });
    }
  }

  async generateText(request: GenerateRequest): Promise<GenerateResult> {
    const client = this.getClient(request.model);
    const options = { timeout: request.timeoutMs, signal: request.signal };
    const base = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      ...(request.system ? { system: request.system } : {}),
      messages: request.messages,
      output_config: { effort: request.effort }
    };
    try {
      const response = this.useFallbacks(request.model)
        ? await client.beta.messages.create({ ...base, betas: [SERVER_FALLBACK_BETA], fallbacks: 'default' }, options)
        : await client.messages.create(base, options);

      this.assertNotRefused(response.stop_reason, request.model);
      const text = extractText(response.content as Array<{ type: string; text?: string }>);
      if (!text) {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: 'Claude returned no text content' });
      }
      return { text, usage: toUsage(response.usage), provider: this.name, model: response.model || request.model, finishReason: response.stop_reason ?? undefined };
    } catch (err) {
      throw this.toProviderError(err, request.model);
    }
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const client = this.getClient(request.model);
    const options = { timeout: request.timeoutMs, signal: request.signal };
    const base = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      ...(request.system ? { system: request.system } : {}),
      messages: request.messages,
      output_config: { effort: request.effort, format: zodOutputFormat(request.schema) }
    };
    try {
      const response = this.useFallbacks(request.model)
        ? await client.beta.messages.parse({ ...base, betas: [SERVER_FALLBACK_BETA], fallbacks: 'default' }, options)
        : await client.messages.parse(base, options);

      this.assertNotRefused(response.stop_reason, request.model);
      if (response.stop_reason === 'max_tokens') {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: `Claude output for ${request.schemaName} was truncated (max_tokens)` });
      }
      // The SDK validates against the schema; re-validate so a provider quirk can never
      // hand unvalidated data to the orchestrator.
      const parsed = request.schema.safeParse(response.parsed_output);
      if (!parsed.success) {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: `Claude output failed ${request.schemaName} validation` });
      }
      return { data: parsed.data, usage: toUsage(response.usage), provider: this.name, model: response.model || request.model };
    } catch (err) {
      throw this.toProviderError(err, request.model);
    }
  }

  async streamText(request: GenerateRequest, onChunk: (chunk: string) => void): Promise<GenerateResult> {
    const client = this.getClient(request.model);
    const options = { timeout: request.timeoutMs, signal: request.signal };
    const base = {
      model: request.model,
      max_tokens: request.maxOutputTokens,
      ...(request.system ? { system: request.system } : {}),
      messages: request.messages,
      output_config: { effort: request.effort }
    };
    try {
      let emitted = '';
      const onText = (delta: string) => {
        emitted += delta;
        onChunk(delta);
      };

      let message: { stop_reason: string | null; content: unknown; usage: unknown; model: string };
      if (this.useFallbacks(request.model)) {
        const stream = client.beta.messages.stream({ ...base, betas: [SERVER_FALLBACK_BETA], fallbacks: 'default' }, options);
        stream.on('text', onText);
        message = await stream.finalMessage();
      } else {
        const stream = client.messages.stream(base, options);
        stream.on('text', onText);
        message = await stream.finalMessage();
      }

      this.assertNotRefused(message.stop_reason, request.model);
      const text = emitted || extractText(message.content as Array<{ type: string; text?: string }>);
      if (!text.trim()) {
        throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: 'Claude stream produced no text' });
      }
      return { text, usage: toUsage(message.usage), provider: this.name, model: message.model || request.model, finishReason: message.stop_reason ?? undefined };
    } catch (err) {
      throw this.toProviderError(err, request.model);
    }
  }

  async listModels(): Promise<string[]> {
    const client = this.getClient('models.list');
    const ids: string[] = [];
    try {
      for await (const model of client.models.list()) {
        ids.push(model.id);
      }
    } catch (err) {
      throw this.toProviderError(err, 'models.list');
    }
    return ids;
  }
}
