import type { z } from 'zod';
import { getAIConfig, ModelCandidate, ModelTask } from '../providers/modelConfig.js';
import { ProviderError, ProviderErrorKind, circuitOpenMs, isTransient } from '../providers/errors.js';
import type { ChatMessage, GenerateResult, ModelProvider, StructuredResult } from '../providers/types.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import { appendLog } from '../observability/logStore.js';

export interface RouterRequest {
  system?: string;
  messages: ChatMessage[];
  /** Override the task policy's output cap for this call only. */
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export interface RouterMeta {
  trace?: RequestTrace;
}

export interface RoutedResult {
  provider: string;
  model: string;
  /** 0 = first-choice model; >0 = a fallback candidate answered. */
  fallbackIndex: number;
  attempts: number;
}

export class AllModelsFailedError extends Error {
  constructor(
    readonly task: ModelTask,
    readonly failures: Array<{ provider: string; model: string; kind: ProviderErrorKind }>
  ) {
    super(
      failures.length === 0
        ? `No model is available for task "${task}"`
        : `All models failed for task "${task}": ${failures.map(f => `${f.provider}:${f.model}=${f.kind}`).join(', ')}`
    );
    this.name = 'AllModelsFailedError';
  }

  /** True when nothing could even be attempted (no provider configured / all circuits open). */
  get noneAvailable(): boolean {
    return this.failures.length === 0;
  }
}

interface CircuitState {
  openUntil: number;
  kind: ProviderErrorKind;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Multi-model routing engine.
 *
 * Responsibilities:
 *  - Map a TASK to an ordered list of model candidates (centralised config, never hardcoded).
 *  - Skip candidates whose provider has no credentials or whose circuit is open.
 *  - Apply per-attempt timeouts and a per-task wall-clock budget.
 *  - Retry transient failures once on the same model, then fall back to the next candidate.
 *  - Never loop: attempts are capped, and every failure opens the relevant circuit.
 *  - Record every attempt (latency, tokens, error class) for observability.
 *
 * The router is provider-independent: it only knows the ModelProvider interface.
 */
export class ModelRouter {
  private circuits = new Map<string, CircuitState>();
  private unavailableModels = new Set<string>();

  constructor(private providers: Map<string, ModelProvider>) {}

  private key(candidate: { provider: string; model: string }): string {
    return `${candidate.provider}:${candidate.model}`;
  }

  /** Marks a configured identifier as not served by its provider (boot-time verification). */
  markModelUnavailable(provider: string, model: string): void {
    this.unavailableModels.add(`${provider}:${model}`);
  }

  /** Circuit key covering every model of a provider (a rejected API key fails them all). */
  private providerKey(provider: string): string {
    return `${provider}:*`;
  }

  private isOpen(key: string): boolean {
    const state = this.circuits.get(key);
    if (!state) return false;
    if (Date.now() >= state.openUntil) {
      this.circuits.delete(key);
      return false;
    }
    return true;
  }

  isCircuitOpen(candidate: { provider: string; model: string }): boolean {
    return this.isOpen(this.key(candidate)) || this.isOpen(this.providerKey(candidate.provider));
  }

  resetCircuits(): void {
    this.circuits.clear();
    this.unavailableModels.clear();
  }

  /** Candidates that would be tried right now for a task, in order. */
  availableCandidates(task: ModelTask): ModelCandidate[] {
    const seen = new Set<string>();
    return getAIConfig().routes[task].filter(candidate => {
      const key = this.key(candidate);
      if (seen.has(key)) return false;
      seen.add(key);
      const provider = this.providers.get(candidate.provider);
      if (!provider || !provider.isConfigured()) return false;
      if (this.unavailableModels.has(key)) return false;
      return !this.isCircuitOpen(candidate);
    });
  }

  /** True when at least one model could serve the task. Lets callers skip straight to a deterministic path. */
  hasModelFor(task: ModelTask): boolean {
    return this.availableCandidates(task).length > 0;
  }

  /** Human-readable routing explanation for the debug endpoint. */
  describeRoutes(): Record<string, Array<{ provider: string; model: string; tier: string; state: string }>> {
    const config = getAIConfig();
    const out: Record<string, Array<{ provider: string; model: string; tier: string; state: string }>> = {};
    for (const [task, candidates] of Object.entries(config.routes)) {
      out[task] = candidates.map(candidate => {
        const provider = this.providers.get(candidate.provider);
        let state = 'ready';
        if (!provider || !provider.isConfigured()) state = 'provider_not_configured';
        else if (this.unavailableModels.has(this.key(candidate))) state = 'model_not_served';
        else if (this.isCircuitOpen(candidate)) {
          const open = this.circuits.get(this.key(candidate)) || this.circuits.get(this.providerKey(candidate.provider));
          state = `circuit_open:${open?.kind}`;
        }
        return { provider: candidate.provider, model: candidate.model, tier: candidate.tier, state };
      });
    }
    return out;
  }

  private async execute<T extends { usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number } }>(
    task: ModelTask,
    meta: RouterMeta,
    streamed: boolean,
    canFallBack: () => boolean,
    run: (provider: ModelProvider, candidate: ModelCandidate, timeoutMs: number) => Promise<T>
  ): Promise<T & RoutedResult> {
    const config = getAIConfig();
    const policy = config.policies[task];
    const candidates = this.availableCandidates(task);
    const failures: Array<{ provider: string; model: string; kind: ProviderErrorKind }> = [];
    const startedAt = Date.now();
    let attempts = 0;
    // Providers that failed in a way that affects all of their models during this task
    // (unreachable, timing out, bad credentials): their other models are not tried.
    const providersToSkip = new Set<string>();

    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      if (providersToSkip.has(candidate.provider)) continue;
      const provider = this.providers.get(candidate.provider)!;
      let sameModelTries = 0;

      while (true) {
        const remaining = policy.totalBudgetMs - (Date.now() - startedAt);
        if (attempts >= config.maxAttemptsPerTask || remaining < 250) {
          throw new AllModelsFailedError(task, failures);
        }

        attempts++;
        sameModelTries++;
        const attemptStart = Date.now();
        try {
          const result = await run(provider, candidate, Math.min(policy.timeoutMs, remaining));
          this.record(meta, {
            task, provider: candidate.provider, model: candidate.model, attempt: attempts, fallback_index: index,
            status: 'ok', latency_ms: Date.now() - attemptStart, streamed,
            input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens,
            cached_input_tokens: result.usage.cachedInputTokens
          });
          return { ...result, provider: candidate.provider, model: candidate.model, fallbackIndex: index, attempts };
        } catch (err) {
          const providerError = err instanceof ProviderError
            ? err
            : new ProviderError({ kind: 'unknown', provider: candidate.provider, model: candidate.model, message: err instanceof Error ? err.message : String(err), cause: err });

          this.record(meta, {
            task, provider: candidate.provider, model: candidate.model, attempt: attempts, fallback_index: index,
            status: 'error', error_kind: providerError.kind, latency_ms: Date.now() - attemptStart, streamed
          });
          failures.push({ provider: candidate.provider, model: candidate.model, kind: providerError.kind });

          // The caller cancelled (client disconnected): stop immediately, no fallback.
          if (providerError.kind === 'aborted') throw providerError;
          // Output already reached the user: a second model would duplicate or contradict it.
          if (!canFallBack()) throw providerError;

          const openFor = circuitOpenMs(providerError.kind, providerError.retryAfterMs);
          if (openFor > 0) {
            // Missing or rejected credentials are a property of the provider, not of one model:
            // none of its models is tried again until the circuit closes.
            const wholeProvider = providerError.kind === 'auth' || providerError.kind === 'not_configured';
            const circuitKey = wholeProvider ? this.providerKey(candidate.provider) : this.key(candidate);
            this.circuits.set(circuitKey, { openUntil: Date.now() + openFor, kind: providerError.kind });
          }

          // A same-model retry must never use up the attempts the remaining candidates need:
          // every candidate still in line keeps its one guaranteed try.
          const candidatesLeft = candidates.slice(index + 1).filter(c => !providersToSkip.has(c.provider)).length;
          const mayRetrySameModel =
            (isTransient(providerError.kind) || providerError.kind === 'invalid_output') &&
            openFor === 0 &&
            sameModelTries <= config.transientRetries &&
            attempts + candidatesLeft < config.maxAttemptsPerTask;
          if (mayRetrySameModel) {
            await sleep(150 + Math.floor(Math.random() * 200));
            continue;
          }

          // Slowness, unreachability and credential problems are properties of the provider,
          // not of one model: go straight to the other provider instead of its sibling model.
          if (['timeout', 'network', 'auth', 'not_configured'].includes(providerError.kind)) {
            providersToSkip.add(candidate.provider);
          }
          break; // next candidate
        }
      }
    }

    throw new AllModelsFailedError(task, failures);
  }

  private record(meta: RouterMeta, record: Parameters<RequestTrace['recordModelCall']>[0]): void {
    if (meta.trace) {
      meta.trace.recordModelCall(record);
    } else {
      // Background work (summaries, preference extraction) has no user turn to attach to.
      appendLog('model_usage_logs', { ...record, request_id: 'background', at: new Date().toISOString() });
    }
  }

  async generateText(task: ModelTask, request: RouterRequest, meta: RouterMeta = {}): Promise<GenerateResult & RoutedResult> {
    const policy = getAIConfig().policies[task];
    return this.execute(task, meta, false, () => true, (provider, candidate, timeoutMs) =>
      provider.generateText({
        model: candidate.model,
        system: request.system,
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens ?? policy.maxOutputTokens,
        effort: policy.effort,
        timeoutMs,
        signal: request.signal
      })
    );
  }

  async generateStructured<T>(
    task: ModelTask,
    request: RouterRequest & { schema: z.ZodType<T>; schemaName: string },
    meta: RouterMeta = {}
  ): Promise<StructuredResult<T> & RoutedResult> {
    const policy = getAIConfig().policies[task];
    return this.execute(task, meta, false, () => true, (provider, candidate, timeoutMs) =>
      provider.generateStructured<T>({
        model: candidate.model,
        system: request.system,
        messages: request.messages,
        maxOutputTokens: request.maxOutputTokens ?? policy.maxOutputTokens,
        effort: policy.effort,
        timeoutMs,
        signal: request.signal,
        schema: request.schema,
        schemaName: request.schemaName
      })
    );
  }

  /**
   * Streams text to `onChunk`. Fallback to another model is only allowed while nothing has
   * been emitted yet — once the student has seen partial output, the error is surfaced.
   */
  async streamText(
    task: ModelTask,
    request: RouterRequest,
    onChunk: (chunk: string) => void,
    meta: RouterMeta = {}
  ): Promise<GenerateResult & RoutedResult> {
    const policy = getAIConfig().policies[task];
    let emitted = false;
    return this.execute(task, meta, true, () => !emitted, (provider, candidate, timeoutMs) =>
      provider.streamText(
        {
          model: candidate.model,
          system: request.system,
          messages: request.messages,
          maxOutputTokens: request.maxOutputTokens ?? policy.maxOutputTokens,
          effort: policy.effort,
          timeoutMs,
          signal: request.signal
        },
        chunk => {
          emitted = true;
          onChunk(chunk);
        }
      )
    );
  }
}
