import './setup.js';
import type { z } from 'zod';
import { dbService } from '../server/db.js';
import { CentralOrchestrator } from '../orchestration/CentralOrchestrator.js';
import { ProviderError, ProviderErrorKind } from '../providers/errors.js';
import type {
  GenerateRequest, GenerateResult, ModelProvider, StructuredRequest, StructuredResult
} from '../providers/types.js';
import type { RawIntentClassification, RawIntentEntities, TurnResult } from '../orchestration/types.js';
import { addDays, getZonedNow } from '../utils/timezone.js';
import { TEST_TIMEZONE } from './setup.js';

export interface RecordedCall {
  kind: 'text' | 'structured' | 'stream';
  provider: string;
  model: string;
  system: string;
  messages: Array<{ role: string; content: string }>;
  schemaName?: string;
}

/**
 * Deterministic stand-in for a model provider. Tests script what "the model" returns and
 * inspect exactly which calls were made, with which model and which context.
 */
export class ScriptedProvider implements ModelProvider {
  calls: RecordedCall[] = [];
  configured = true;
  /** Fail every call (or selected ones) with this provider error. */
  failWith: ProviderErrorKind | ((call: RecordedCall) => ProviderErrorKind | undefined) | null = null;
  delayMs = 0;
  textReply: string | ((call: RecordedCall) => string) = 'Okay.';
  structuredReply: (call: RecordedCall) => unknown = () => {
    throw new Error('ScriptedProvider.structuredReply is not configured for this test');
  };
  models: string[] = [];

  constructor(readonly name: string) {}

  isConfigured(): boolean {
    return this.configured;
  }

  private async before(call: RecordedCall, request: GenerateRequest): Promise<void> {
    this.calls.push(call);
    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        const limit = setTimeout(() => {
          clearTimeout(timer);
          reject(new ProviderError({ kind: 'timeout', provider: this.name, model: request.model, message: 'timed out' }));
        }, request.timeoutMs);
        timer.unref?.();
        limit.unref?.();
      });
    }
    const failure = typeof this.failWith === 'function' ? this.failWith(call) : this.failWith;
    if (failure) {
      throw new ProviderError({ kind: failure, provider: this.name, model: request.model, message: `scripted ${failure}` });
    }
  }

  private record(kind: RecordedCall['kind'], request: GenerateRequest, schemaName?: string): RecordedCall {
    return {
      kind, provider: this.name, model: request.model, system: request.system || '',
      messages: request.messages.map(m => ({ role: m.role, content: m.content })), schemaName
    };
  }

  async generateText(request: GenerateRequest): Promise<GenerateResult> {
    const call = this.record('text', request);
    await this.before(call, request);
    const text = typeof this.textReply === 'function' ? this.textReply(call) : this.textReply;
    return { text, usage: { inputTokens: 120, outputTokens: 30 }, provider: this.name, model: request.model };
  }

  async generateStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const call = this.record('structured', request, request.schemaName);
    await this.before(call, request);
    const parsed = (request.schema as z.ZodType<T>).safeParse(this.structuredReply(call));
    if (!parsed.success) {
      throw new ProviderError({ kind: 'invalid_output', provider: this.name, model: request.model, message: 'scripted output failed schema validation' });
    }
    return { data: parsed.data, usage: { inputTokens: 300, outputTokens: 80 }, provider: this.name, model: request.model };
  }

  async streamText(request: GenerateRequest, onChunk: (chunk: string) => void): Promise<GenerateResult> {
    const call = this.record('stream', request);
    await this.before(call, request);
    const text = typeof this.textReply === 'function' ? this.textReply(call) : this.textReply;
    for (const piece of text.match(/.{1,12}/gs) || []) onChunk(piece);
    return { text, usage: { inputTokens: 120, outputTokens: 30 }, provider: this.name, model: request.model };
  }

  async listModels(): Promise<string[]> {
    return this.models;
  }

  callsOf(kind: RecordedCall['kind'], schemaName?: string): RecordedCall[] {
    return this.calls.filter(c => c.kind === kind && (!schemaName || c.schemaName === schemaName));
  }
}

const EMPTY_ENTITIES: RawIntentEntities = {
  title: '', date: '', date_expression: '', time: '', time_expression: '', location: '', description: '',
  content: '', category: '', repeat: 'unspecified', priority: 'unspecified', notification_offsets_minutes: [],
  target_reference: 'none', target_title: '', target_date: '', new_title: '', query: '', tasks: [],
  available_from: '', available_until: ''
};

export function entities(partial: Partial<RawIntentEntities> = {}): RawIntentEntities {
  return { ...EMPTY_ENTITIES, ...partial };
}

/** Builds a complete, schema-valid classification as a model would return it. */
export function classification(partial: Partial<Omit<RawIntentClassification, 'entities'>> & { entities?: Partial<RawIntentEntities> } = {}): RawIntentClassification {
  const { entities: e, ...rest } = partial;
  return {
    intent: 'conversation',
    confidence: 0.95,
    explicit_action_requested: false,
    requires_clarification: false,
    clarification_question: '',
    continues_pending_request: false,
    language: 'en',
    complexity: 'simple',
    additional_actions: [],
    topic: '',
    topic_shift: 'continue',
    salient_entities: [],
    reasoning_summary: 'scripted',
    ...rest,
    entities: entities(e)
  };
}

/** Extracts the student's current message from the classifier prompt. */
export function currentMessageOf(call: RecordedCall): string {
  const content = call.messages[call.messages.length - 1]?.content || '';
  const match = content.match(/CURRENT MESSAGE:\n(".*")\s*$/s);
  return match ? JSON.parse(match[1]) : '';
}

export interface Harness {
  orchestrator: CentralOrchestrator;
  gemini: ScriptedProvider;
  anthropic: ScriptedProvider;
  say(userId: string, text: string, extra?: Partial<Parameters<CentralOrchestrator['handleTurn']>[0]>): Promise<TurnResult>;
}

/**
 * An orchestrator wired to scripted providers.
 *  - `models: 'both'`  : Gemini + Claude scripted and available
 *  - `models: 'none'`  : no provider configured (deterministic / offline mode)
 */
export function createHarness(options: { models?: 'both' | 'gemini' | 'anthropic' | 'none'; classify?: (message: string, call: RecordedCall) => RawIntentClassification } = {}): Harness {
  const mode = options.models || 'both';
  const gemini = new ScriptedProvider('gemini');
  const anthropic = new ScriptedProvider('anthropic');
  gemini.configured = mode === 'both' || mode === 'gemini';
  anthropic.configured = mode === 'both' || mode === 'anthropic';

  const classify = options.classify || (() => classification());
  const structured = (call: RecordedCall) => {
    if (call.schemaName === 'IntentClassification') return classify(currentMessageOf(call), call);
    if (call.schemaName === 'LearnedPreference') return { fact: '', category: 'General', replaces: '' };
    throw new Error(`No scripted reply for schema ${call.schemaName}`);
  };
  gemini.structuredReply = structured;
  anthropic.structuredReply = structured;

  const orchestrator = new CentralOrchestrator({
    providers: new Map<string, ModelProvider>([['gemini', gemini], ['anthropic', anthropic]])
  });

  return {
    orchestrator,
    gemini,
    anthropic,
    say: (userId, text, extra = {}) =>
      orchestrator.handleTurn({ userId, text, channel: 'chat', clientTimezone: TEST_TIMEZONE, ...extra })
  };
}

let userCounter = 0;
/** A brand-new user with no records, so tests never depend on seed data or on each other. */
export function createUser(label = 'student'): string {
  userCounter++;
  return dbService.createUser(`${label}-${Date.now()}-${userCounter}@example.test`, `Test ${label} ${userCounter}`).id;
}

export function today(): string {
  return getZonedNow(TEST_TIMEZONE).date;
}

export function tomorrow(): string {
  return addDays(today(), 1);
}

/** The next calendar date (strictly after today) that falls on the given weekday (0 = Sunday). */
export function nextWeekday(weekday: number): string {
  const base = today();
  for (let offset = 1; offset <= 7; offset++) {
    const candidate = addDays(base, offset);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === weekday) return candidate;
  }
  return base;
}

export function remindersOf(userId: string) {
  return dbService.getReminders(userId);
}

export function eventsOf(userId: string) {
  return dbService.getEvents(userId);
}

export function vaultOf(userId: string) {
  return dbService.getMemoryVaultItems(userId);
}
