import { appendLog, hashUserId, newRequestId, recentLogs, summarizeLatencies, LatencySummary } from './logStore.js';
import type { ModelTask } from '../providers/modelConfig.js';
import type { ProviderErrorKind } from '../providers/errors.js';

export type TurnStage =
  | 'input_processing'
  | 'context_retrieval'
  | 'intent_classification'
  | 'model_selection'
  | 'agent_execution'
  | 'tool_execution'
  | 'response_generation'
  | 'persistence';

export interface ModelCallRecord {
  request_id: string;
  task: ModelTask;
  provider: string;
  model: string;
  attempt: number;
  fallback_index: number;
  status: 'ok' | 'error';
  error_kind?: ProviderErrorKind;
  latency_ms: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_input_tokens?: number;
  streamed: boolean;
  at: string;
}

export interface ToolCallRecord {
  tool: string;
  agent: string;
  status: 'ok' | 'error' | 'denied' | 'duplicate' | 'invalid_input';
  error_code?: string;
  latency_ms: number;
  record_id?: string;
}

export interface TurnDecision {
  intent: string;
  confidence: number;
  explicit_action_requested: boolean;
  classifier: 'model' | 'heuristic' | 'state' | 'fast_path';
  agent: string;
  gate: 'not_applicable' | 'authorized' | 'blocked_not_explicit' | 'blocked_low_confidence' | 'needs_clarification';
  complexity: 'simple' | 'moderate' | 'complex';
  language: string;
  /** Short, content-free explanations of why this route was taken. */
  reasons: string[];
}

/**
 * Per-turn trace. Collects stage latencies, the routing decision, every model attempt and
 * every tool call, then writes a single `agent_execution_logs` record when the turn ends.
 * This is the answer to "why did Xena pick this agent / this model?".
 */
export class RequestTrace {
  readonly requestId: string;
  readonly userRef: string;
  readonly startedAt = Date.now();
  readonly stages: Partial<Record<TurnStage, number>> = {};
  readonly modelCalls: ModelCallRecord[] = [];
  readonly toolCalls: ToolCallRecord[] = [];
  decision: TurnDecision | null = null;
  /** Content-free annotations added while the turn runs (e.g. a truth-guard correction). */
  readonly notes: string[] = [];
  private finished = false;

  constructor(
    userId: string,
    readonly conversationId: string,
    readonly channel: 'chat' | 'voice'
  ) {
    this.requestId = newRequestId();
    this.userRef = hashUserId(userId);
  }

  async time<T>(stage: TurnStage, fn: () => Promise<T> | T): Promise<T> {
    const start = Date.now();
    try {
      return await fn();
    } finally {
      this.stages[stage] = (this.stages[stage] || 0) + (Date.now() - start);
    }
  }

  addStage(stage: TurnStage, ms: number): void {
    this.stages[stage] = (this.stages[stage] || 0) + ms;
  }

  recordModelCall(record: Omit<ModelCallRecord, 'request_id' | 'at'>): void {
    const full: ModelCallRecord = { ...record, request_id: this.requestId, at: new Date().toISOString() };
    this.modelCalls.push(full);
    appendLog('model_usage_logs', full as unknown as Record<string, unknown>);
  }

  recordToolCall(record: ToolCallRecord): void {
    this.toolCalls.push(record);
  }

  note(reason: string): void {
    this.notes.push(reason);
  }

  finish(status: 'ok' | 'degraded' | 'error', errorKind?: string): void {
    if (this.finished) return;
    this.finished = true;
    const okCalls = this.modelCalls.filter(c => c.status === 'ok');
    appendLog('agent_execution_logs', {
      request_id: this.requestId,
      at: new Date(this.startedAt).toISOString(),
      user_ref: this.userRef,
      conversation_id: this.conversationId,
      channel: this.channel,
      status,
      error_kind: errorKind,
      total_ms: Date.now() - this.startedAt,
      stages_ms: this.stages,
      decision: this.decision,
      models: this.modelCalls.map(c => ({
        task: c.task, provider: c.provider, model: c.model, status: c.status,
        error_kind: c.error_kind, latency_ms: c.latency_ms, fallback_index: c.fallback_index
      })),
      model_call_count: this.modelCalls.length,
      input_tokens: okCalls.reduce((sum, c) => sum + (c.input_tokens || 0), 0),
      output_tokens: okCalls.reduce((sum, c) => sum + (c.output_tokens || 0), 0),
      tools: this.toolCalls
    });
  }
}

/** Aggregated latency + usage view over the in-memory window, for the debug endpoint. */
export function buildMetricsSnapshot(): {
  turns: number;
  total: LatencySummary;
  stages: Record<string, LatencySummary>;
  by_intent: Record<string, number>;
  model_calls: Record<string, { calls: number; errors: number; latency: LatencySummary; input_tokens: number; output_tokens: number }>;
} {
  const turns = recentLogs<any>('agent_execution_logs', 300);
  const stages: Record<string, number[]> = {};
  const byIntent: Record<string, number> = {};
  for (const turn of turns) {
    for (const [stage, ms] of Object.entries(turn.stages_ms || {})) {
      (stages[stage] ||= []).push(ms as number);
    }
    const intent = turn.decision?.intent || 'unknown';
    byIntent[intent] = (byIntent[intent] || 0) + 1;
  }

  const calls = recentLogs<ModelCallRecord>('model_usage_logs', 300);
  const grouped: Record<string, ModelCallRecord[]> = {};
  for (const call of calls) {
    (grouped[`${call.provider}:${call.model}:${call.task}`] ||= []).push(call);
  }

  return {
    turns: turns.length,
    total: summarizeLatencies(turns.map(t => t.total_ms)),
    stages: Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, summarizeLatencies(v)])),
    by_intent: byIntent,
    model_calls: Object.fromEntries(Object.entries(grouped).map(([key, list]) => [key, {
      calls: list.length,
      errors: list.filter(c => c.status === 'error').length,
      latency: summarizeLatencies(list.filter(c => c.status === 'ok').map(c => c.latency_ms)),
      input_tokens: list.reduce((s, c) => s + (c.input_tokens || 0), 0),
      output_tokens: list.reduce((s, c) => s + (c.output_tokens || 0), 0)
    }]))
  };
}
