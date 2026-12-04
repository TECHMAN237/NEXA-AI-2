/**
 * Centralised model + orchestration configuration.
 *
 * Every model identifier used by the Xena Intelligent Orchestration Engine is resolved here
 * from environment variables. Business logic refers to TASKS and TIERS, never to model IDs.
 *
 * Default identifiers:
 *  - Gemini defaults are the identifiers the application already shipped with
 *    (backend/server/gemini.ts) so behaviour is unchanged when nothing is configured.
 *  - Anthropic defaults are current Claude API identifiers. They are checked against the
 *    live Models API at boot and by `npm run models:verify` (`verifyConfiguredModels` in
 *    orchestration/index.ts). The boot check only REPORTS an identifier the provider does
 *    not list; it does not remove it. At call time, a "model not found" answer opens that
 *    model's circuit for an hour, so it is skipped rather than called on every request.
 */

export type ProviderName = 'gemini' | 'anthropic';
export type ModelTier = 'fast' | 'standard' | 'advanced' | 'complex';

export type ModelTask =
  | 'intent_classification'
  | 'simple_conversation'
  | 'conversation'
  | 'response_generation'
  | 'summarization'
  | 'memory_extraction'
  | 'ambiguity_resolution'
  | 'complex_planning'
  | 'complex_reasoning';

export const MODEL_TASKS: ModelTask[] = [
  'intent_classification',
  'simple_conversation',
  'conversation',
  'response_generation',
  'summarization',
  'memory_extraction',
  'ambiguity_resolution',
  'complex_planning',
  'complex_reasoning'
];

export interface ModelCandidate {
  provider: ProviderName;
  model: string;
  tier: ModelTier;
}

export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface TaskPolicy {
  /** Hard wall-clock budget for a single model attempt. */
  timeoutMs: number;
  /** Hard wall-clock budget for the whole task, across every fallback attempt. */
  totalBudgetMs: number;
  maxOutputTokens: number;
  effort: ReasoningEffort;
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : undefined;
}

function envInt(name: string, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function envFloat(name: string, fallback: number, min: number, max: number): number {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = env(name);
  if (!raw) return fallback;
  return !['0', 'false', 'off', 'no'].includes(raw.toLowerCase());
}

function envIntList(name: string, fallback: number[]): number[] {
  const raw = env(name);
  if (!raw) return fallback;
  const parsed = raw
    .split(',')
    .map(part => Number.parseInt(part.trim(), 10))
    .filter(n => Number.isFinite(n) && n >= 0);
  return parsed.length > 0 ? parsed : fallback;
}

export interface XenaAIConfig {
  orchestratorEnabled: boolean;
  models: {
    gemini: { fast: string; standard: string; advanced: string };
    anthropic: { fast: string; complex: string };
  };
  routes: Record<ModelTask, ModelCandidate[]>;
  policies: Record<ModelTask, TaskPolicy>;
  /** Extra same-model retries for transient failures (network / 5xx / overloaded). */
  transientRetries: number;
  /** Hard cap on attempts for one task, across all candidates. */
  maxAttemptsPerTask: number;
  anthropicServerFallbacks: boolean;
  intent: {
    /** Below this confidence a mutating intent is never executed; Xena asks instead. */
    actionConfidenceThreshold: number;
    /** Below this confidence the request is escalated to the ambiguity-resolution model. */
    escalationConfidenceThreshold: number;
    escalationEnabled: boolean;
  };
  memory: {
    shortTermMessages: number;
    /** Estimated-token ceiling for the short-term window (the count limit still applies). */
    windowTokenBudget: number;
    summaryTriggerMessages: number;
    /** Estimated tokens waiting outside the window that also trigger a summary refresh. */
    summaryTriggerTokens: number;
    summaryMaxChars: number;
    pendingActionTtlMinutes: number;
    preferenceExtractionEnabled: boolean;
  };
  notifications: {
    defaultReminderOffsetsMinutes: number[];
    defaultEventOffsetsMinutes: number[];
    workerIntervalMs: number;
    maxAttempts: number;
    maxLatenessMinutes: number;
    untimedEventHour: number;
  };
  /**
   * auto     : verified templates for simple single-step results in English/French, a model
   *            for everything that needs synthesis (lists, plans, other languages, multi-step).
   * model    : always phrase with a model (template is the fallback).
   * template : never call a model for confirmations.
   */
  responseGeneration: 'auto' | 'model' | 'template';
  defaultTimezone?: string;
  rateLimitPerMinute: number;
  /** Soft latency budget for one turn; optional model calls are skipped once most of it is spent. */
  turnBudgetMs: number;
  turnDedupeWindowMs: number;
  debugToken?: string;
}

const TASK_ENV_KEY: Record<ModelTask, string> = {
  intent_classification: 'INTENT_CLASSIFICATION',
  simple_conversation: 'SIMPLE_CONVERSATION',
  conversation: 'CONVERSATION',
  response_generation: 'RESPONSE_GENERATION',
  summarization: 'SUMMARIZATION',
  memory_extraction: 'MEMORY_EXTRACTION',
  ambiguity_resolution: 'AMBIGUITY_RESOLUTION',
  complex_planning: 'COMPLEX_PLANNING',
  complex_reasoning: 'COMPLEX_REASONING'
};

function parseRouteOverride(raw: string | undefined): ModelCandidate[] | null {
  if (!raw) return null;
  const candidates: ModelCandidate[] = [];
  for (const part of raw.split(',')) {
    const [provider, ...rest] = part.trim().split(':');
    const model = rest.join(':').trim();
    if ((provider === 'gemini' || provider === 'anthropic') && model) {
      candidates.push({ provider, model, tier: 'standard' });
    }
  }
  return candidates.length > 0 ? candidates : null;
}

function buildConfig(): XenaAIConfig {
  const models = {
    gemini: {
      fast: env('GEMINI_MODEL_FAST') || 'gemini-3.1-flash-lite',
      standard: env('GEMINI_MODEL_DEFAULT') || 'gemini-flash-latest',
      advanced: env('GEMINI_MODEL_ADVANCED') || 'gemini-3.8-flash'
    },
    anthropic: {
      fast: env('ANTHROPIC_MODEL_FAST') || 'claude-haiku-5-5',
      complex: env('ANTHROPIC_MODEL_COMPLEX') || 'claude-opus-5-5'
    }
  };

  const gFast: ModelCandidate = { provider: 'gemini', model: models.gemini.fast, tier: 'fast' };
  const gStandard: ModelCandidate = { provider: 'gemini', model: models.gemini.standard, tier: 'standard' };
  const gAdvanced: ModelCandidate = { provider: 'gemini', model: models.gemini.advanced, tier: 'advanced' };
  const aFast: ModelCandidate = { provider: 'anthropic', model: models.anthropic.fast, tier: 'fast' };
  const aComplex: ModelCandidate = { provider: 'anthropic', model: models.anthropic.complex, tier: 'complex' };

  // Routing table. Order = preference; later entries are controlled fallbacks.
  //  - Fast, high-volume work stays on Gemini; a fast Claude model is the cross-provider fallback.
  //  - Deep reasoning goes to Claude Opus; Gemini is the cross-provider fallback.
  const defaults: Record<ModelTask, ModelCandidate[]> = {
    intent_classification: [gFast, gStandard, aFast],
    simple_conversation: [gFast, gStandard, aFast],
    conversation: [gStandard, gFast, aFast],
    response_generation: [gFast, gStandard, aFast],
    summarization: [gFast, gStandard, aFast],
    memory_extraction: [gFast, aFast],
    ambiguity_resolution: [aComplex, gAdvanced, gStandard],
    complex_planning: [aComplex, gAdvanced, gStandard],
    complex_reasoning: [aComplex, gAdvanced, gStandard]
  };

  const routes = {} as Record<ModelTask, ModelCandidate[]>;
  for (const task of MODEL_TASKS) {
    routes[task] = parseRouteOverride(env(`XENA_ROUTE_${TASK_ENV_KEY[task]}`)) || defaults[task];
  }

  const intentTimeout = envInt('XENA_TIMEOUT_INTENT_MS', 4000, 500, 60000);
  const conversationTimeout = envInt('XENA_TIMEOUT_CONVERSATION_MS', 20000, 1000, 120000);
  const responseTimeout = envInt('XENA_TIMEOUT_RESPONSE_MS', 8000, 1000, 60000);
  const summaryTimeout = envInt('XENA_TIMEOUT_SUMMARY_MS', 15000, 1000, 120000);
  const complexTimeout = envInt('XENA_TIMEOUT_COMPLEX_MS', 60000, 5000, 300000);

  const policies: Record<ModelTask, TaskPolicy> = {
    intent_classification: { timeoutMs: intentTimeout, totalBudgetMs: intentTimeout * 2.5, maxOutputTokens: 2048, effort: 'low' },
    simple_conversation: { timeoutMs: conversationTimeout, totalBudgetMs: conversationTimeout * 1.5, maxOutputTokens: 1024, effort: 'low' },
    conversation: { timeoutMs: conversationTimeout, totalBudgetMs: conversationTimeout * 1.5, maxOutputTokens: 4096, effort: 'low' },
    response_generation: { timeoutMs: responseTimeout, totalBudgetMs: responseTimeout * 1.5, maxOutputTokens: 2048, effort: 'low' },
    summarization: { timeoutMs: summaryTimeout, totalBudgetMs: summaryTimeout * 2, maxOutputTokens: 2048, effort: 'low' },
    memory_extraction: { timeoutMs: summaryTimeout, totalBudgetMs: summaryTimeout, maxOutputTokens: 1024, effort: 'low' },
    ambiguity_resolution: { timeoutMs: complexTimeout / 2, totalBudgetMs: complexTimeout, maxOutputTokens: 4096, effort: 'medium' },
    complex_planning: { timeoutMs: complexTimeout, totalBudgetMs: complexTimeout * 1.5, maxOutputTokens: 16000, effort: 'high' },
    complex_reasoning: { timeoutMs: complexTimeout, totalBudgetMs: complexTimeout * 1.5, maxOutputTokens: 16000, effort: 'high' }
  };

  return {
    orchestratorEnabled: (env('XENA_ORCHESTRATOR') || 'on').toLowerCase() !== 'off',
    models,
    routes,
    policies,
    transientRetries: envInt('XENA_MODEL_TRANSIENT_RETRIES', 1, 0, 3),
    maxAttemptsPerTask: envInt('XENA_MODEL_MAX_ATTEMPTS', 4, 1, 8),
    anthropicServerFallbacks: envBool('ANTHROPIC_SERVER_FALLBACKS', true),
    intent: {
      actionConfidenceThreshold: envFloat('XENA_ACTION_CONFIDENCE_THRESHOLD', 0.7, 0, 1),
      escalationConfidenceThreshold: envFloat('XENA_ESCALATION_CONFIDENCE_THRESHOLD', 0.55, 0, 1),
      escalationEnabled: envBool('XENA_INTENT_ESCALATION', true)
    },
    memory: {
      shortTermMessages: envInt('XENA_CONTEXT_WINDOW_MESSAGES', 12, 2, 60),
      windowTokenBudget: envInt('XENA_CONTEXT_WINDOW_TOKENS', 3000, 200, 100000),
      summaryTriggerMessages: envInt('XENA_SUMMARY_TRIGGER_MESSAGES', 8, 2, 100),
      summaryTriggerTokens: envInt('XENA_SUMMARY_TRIGGER_TOKENS', 1500, 100, 100000),
      summaryMaxChars: envInt('XENA_SUMMARY_MAX_CHARS', 2400, 400, 12000),
      pendingActionTtlMinutes: envInt('XENA_PENDING_ACTION_TTL_MINUTES', 15, 1, 240),
      preferenceExtractionEnabled: envBool('XENA_PREFERENCE_EXTRACTION', true)
    },
    notifications: {
      defaultReminderOffsetsMinutes: envIntList('XENA_DEFAULT_REMINDER_OFFSETS_MINUTES', [0]),
      defaultEventOffsetsMinutes: envIntList('XENA_DEFAULT_EVENT_OFFSETS_MINUTES', [4320, 1440, 0]),
      workerIntervalMs: envInt('XENA_NOTIFICATION_WORKER_INTERVAL_MS', 5000, 500, 600000),
      maxAttempts: envInt('XENA_NOTIFICATION_MAX_ATTEMPTS', 4, 1, 20),
      maxLatenessMinutes: envInt('XENA_NOTIFICATION_MAX_LATENESS_MINUTES', 120, 1, 100000),
      untimedEventHour: envInt('XENA_UNTIMED_EVENT_NOTIFICATION_HOUR', 8, 0, 23)
    },
    responseGeneration: ((): 'auto' | 'model' | 'template' => {
      const mode = (env('XENA_RESPONSE_GENERATION') || 'auto').toLowerCase();
      return mode === 'model' || mode === 'template' ? mode : 'auto';
    })(),
    defaultTimezone: env('XENA_DEFAULT_TIMEZONE'),
    rateLimitPerMinute: envInt('XENA_CHAT_RATE_LIMIT_PER_MINUTE', 40, 0, 100000),
    turnBudgetMs: envInt('XENA_TURN_BUDGET_MS', 12000, 1000, 600000),
    turnDedupeWindowMs: envInt('XENA_TURN_DEDUPE_WINDOW_MS', 20000, 0, 600000),
    debugToken: env('XENA_DEBUG_TOKEN')
  };
}

let cached: XenaAIConfig | null = null;

export function getAIConfig(): XenaAIConfig {
  if (!cached) cached = buildConfig();
  return cached;
}

/** Re-reads environment variables. Used by tests and by `models:verify`. */
export function resetAIConfig(): void {
  cached = null;
}
