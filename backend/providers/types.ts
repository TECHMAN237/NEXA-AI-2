import type { z } from 'zod';
import type { ReasoningEffort } from './modelConfig.js';

/**
 * Provider-neutral model interface. The orchestrator, router and agents depend only on
 * this file; nothing outside backend/providers imports a vendor SDK.
 */

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export interface GenerateRequest {
  model: string;
  system?: string;
  messages: ChatMessage[];
  maxOutputTokens: number;
  effort: ReasoningEffort;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface GenerateResult {
  text: string;
  usage: TokenUsage;
  provider: string;
  model: string;
  finishReason?: string;
}

export interface StructuredRequest<T> extends GenerateRequest {
  schema: z.ZodType<T>;
  schemaName: string;
}

export interface StructuredResult<T> {
  data: T;
  usage: TokenUsage;
  provider: string;
  model: string;
}

export interface ModelProvider {
  readonly name: string;
  /** True when credentials for this provider are present. Never throws. */
  isConfigured(): boolean;
  generateText(request: GenerateRequest): Promise<GenerateResult>;
  generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>>;
  streamText(request: GenerateRequest, onChunk: (chunk: string) => void): Promise<GenerateResult>;
  /** Model identifiers the provider currently serves. Used for boot-time verification. */
  listModels(): Promise<string[]>;
}
