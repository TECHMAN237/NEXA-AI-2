import '../tests/setup.js';
import type {
  AgentOutcome, ConversationState, IntentName, RawIntentClassification, TurnInput, TurnResult
} from '../orchestration/types.js';
import type { ProviderErrorKind } from '../providers/errors.js';
import type { Harness, RecordedCall } from '../tests/helpers.js';
import { addDays, getZonedNow } from '../utils/timezone.js';
import { TEST_TIMEZONE } from '../tests/setup.js';

/**
 * Conversation benchmark — scenario language.
 *
 * A scenario is a whole conversation: the student's messages in order, and what must be
 * true after each one (what Xena understood, what it did, what it stored, what it said).
 * Scenarios are data. The runner (runner.ts) executes them against the real orchestrator,
 * agents, tools and data layer; only the model providers are scripted, so a run needs no
 * API key and its result does not depend on a provider's mood.
 */

export const DATASET_VERSION = '1.0.0';

export const CATEGORIES = [
  ['greetings', 'Simple greetings'],
  ['natural', 'Natural conversations'],
  ['long', 'Long conversations'],
  ['topic_switch', 'Topic switching'],
  ['topic_resume', 'Topic resumption'],
  ['ambiguous', 'Ambiguous requests'],
  ['multi_message', 'Multi-message commands'],
  ['corrections', 'Corrections'],
  ['follow_up', 'Follow-up questions'],
  ['reminders', 'Reminder management'],
  ['events', 'Event management'],
  ['planning', 'Planning'],
  ['study', 'Study Tracking'],
  ['vault', 'Vault'],
  ['voice', 'Voice interactions'],
  ['multilingual', 'Multilingual conversations'],
  ['context', 'Context retrieval'],
  ['fallback', 'Model fallback'],
  ['multi_agent', 'Multi-agent collaboration'],
  ['failed_ops', 'Failed operations']
] as const;

export type CategoryKey = typeof CATEGORIES[number][0];

/** Root-cause classes used to label a failed expectation (mission 02, part 11.4). */
export const FAILURE_CLASSES = [
  'intent_failure',
  'context_failure',
  'memory_failure',
  'model_selection_failure',
  'agent_delegation_failure',
  'tool_execution_failure',
  'response_generation_failure',
  'provider_failure',
  'voice_transcription_failure'
] as const;

export type FailureClass = typeof FAILURE_CLASSES[number];

/** Everything a scenario can look at while it runs. */
export interface World {
  h: Harness;
  /** The student this conversation belongs to. */
  user: string;
  /** Creates another, unrelated student (isolation scenarios). */
  newUser(label?: string): string;
  state(userId?: string): ConversationState;
  reminders(userId?: string): any[];
  events(userId?: string): any[];
  vault(userId?: string): any[];
  plans(userId?: string): any[];
  /** Calls made to the conversation model, oldest first. */
  conversationCalls(): RecordedCall[];
  /** Calls made to the intent classifier model, oldest first. */
  classifierCalls(): RecordedCall[];
  /** Every scripted model call made during the turn that just ran. */
  turnCalls: RecordedCall[];
  /** Free space for a scenario to carry values from one step to a later one. */
  vars: Record<string, any>;
}

export interface RecordMatch {
  title?: RegExp;
  date?: string;
  time?: string;
  location?: RegExp;
  content?: RegExp;
  repeat?: string;
}

export interface TurnSpec {
  /** The student's message. */
  say: string;
  /** Sent through the voice channel (spoken style, transcript normalisation). */
  voice?: boolean;
  extra?: Partial<TurnInput>;
  /** Runs just before the message is sent (script a reply, break a provider, …). */
  before?: (world: World) => void | Promise<void>;

  // ---- What must be true once Xena has answered -------------------------------------
  /** The operation Xena settled on for this turn. */
  intent?: IntentName | IntentName[];
  /** Outcome of the first agent result; 'none' = pure conversation, no agent ran. */
  outcome?: AgentOutcome | 'none';
  /** Outcomes of every agent result, in order (multi-operation turns). */
  outcomes?: AgentOutcome[];
  /** Decision of the authorization gate. */
  gate?: string;
  reply?: RegExp | RegExp[];
  replyNot?: RegExp | RegExp[];
  /** Record counts after the turn. */
  reminders?: number;
  events?: number;
  vault?: number;
  plans?: number;
  hasReminder?: RecordMatch;
  hasEvent?: RecordMatch;
  hasVault?: RecordMatch;
  /** The open request Xena is waiting on after the turn (null = none). */
  pending?: IntentName | null;
  status?: TurnResult['status'];
  /** This message must not create, change or delete any record. */
  unchanged?: boolean;
  /** Free-form check. Returns a description of what is wrong, or nothing. */
  check?: (world: World, turn: TurnResult) => string | undefined | void;
  /** Failure class reported when `check` fails (default: context_failure). */
  checkClass?: FailureClass;
}

export interface ScenarioOptions {
  /** Which scripted providers exist. 'none' = deterministic mode, no model at all. */
  models?: 'both' | 'gemini' | 'anthropic' | 'none';
  /** What the scripted intent classifier returns for a message. */
  classify?: (message: string, call: RecordedCall) => RawIntentClassification;
  /** Replies of the scripted conversation model, used in order (the last one repeats). */
  replies?: string[];
  /** Providers that fail for the whole scenario. */
  fail?: { gemini?: ProviderErrorKind; anthropic?: ProviderErrorKind };
  /** Configuration overrides for the scenario (restored afterwards). */
  env?: Record<string, string>;
  /** Seeds records before the first message. */
  setup?: (world: World) => void | Promise<void>;
  /** Checked once the conversation is over. Returns what is wrong, or nothing. */
  after?: (world: World) => string | undefined | void;
  afterClass?: FailureClass;
  /** Always runs at the end, pass or fail (undo a patched dependency). */
  cleanup?: (world: World) => void;
  /** The whole conversation must leave every record untouched. */
  negative?: boolean;
  /** Class used for record / intent mismatches in this scenario instead of the default. */
  failureClass?: FailureClass;
}

export interface Scenario extends ScenarioOptions {
  id: string;
  category: CategoryKey;
  name: string;
  turns: TurnSpec[];
}

const counters = new Map<CategoryKey, number>();

function nextId(category: CategoryKey): string {
  const n = (counters.get(category) || 0) + 1;
  counters.set(category, n);
  return `${category}-${String(n).padStart(2, '0')}`;
}

/** A conversation and what must hold after each message. */
export function scenario(category: CategoryKey, name: string, turns: TurnSpec[], options: ScenarioOptions = {}): Scenario {
  return { id: nextId(category), category, name, turns, ...options };
}

/**
 * A negative test: whatever the student says in this conversation, no record may be
 * created, changed or deleted, and no operation may be reported as done.
 */
export function negative(category: CategoryKey, name: string, turns: Array<string | TurnSpec>, options: ScenarioOptions = {}): Scenario {
  return {
    id: nextId(category), category, name, negative: true,
    turns: turns.map(t => typeof t === 'string' ? { say: t } : t),
    ...options
  };
}

// ---- Dates -----------------------------------------------------------------------------

function today(): string {
  return getZonedNow(TEST_TIMEZONE).date;
}

function nextWeekday(weekday: number): string {
  const base = today();
  for (let offset = 1; offset <= 7; offset++) {
    const candidate = addDays(base, offset);
    const [y, m, d] = candidate.split('-').map(Number);
    if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === weekday) return candidate;
  }
  return base;
}

/** Calendar dates in the benchmark's timezone, resolved when the scenarios are loaded. */
export const D = {
  today: today(),
  tomorrow: addDays(today(), 1),
  inDays: (n: number) => addDays(today(), n),
  /** The next date strictly after today falling on that weekday. */
  sunday: nextWeekday(0),
  monday: nextWeekday(1),
  tuesday: nextWeekday(2),
  wednesday: nextWeekday(3),
  thursday: nextWeekday(4),
  friday: nextWeekday(5),
  saturday: nextWeekday(6)
};

// ---- Small helpers for free-form checks ------------------------------------------------

/** System prompt of the most recent conversation-model call ('' if there was none). */
export function lastSystem(world: World): string {
  return world.conversationCalls().at(-1)?.system || '';
}

/** Messages sent with the most recent conversation-model call. */
export function lastMessages(world: World): string {
  return (world.conversationCalls().at(-1)?.messages || []).map(m => m.content).join('\n');
}

/** Chooses the scripted classification by matching the student's message. */
export function byMessage(
  rules: Array<[RegExp, RawIntentClassification]>,
  otherwise: RawIntentClassification
): (message: string) => RawIntentClassification {
  return message => {
    for (const [pattern, result] of rules) if (pattern.test(message)) return result;
    return otherwise;
  };
}

/** Minutes covered by a plan block written as "HH:MM - HH:MM". */
export function blockMinutes(time: string): number {
  const [a, b] = time.split(' - ').map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)));
  return b - a;
}
