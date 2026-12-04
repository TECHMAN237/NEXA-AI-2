import '../tests/setup.js';
import { performance } from 'node:perf_hooks';
import { dbService } from '../server/db.js';
import { conversationStateStore } from '../memory/ConversationStateStore.js';
import { resetAIConfig } from '../providers/modelConfig.js';
import { MUTATING_INTENTS } from '../orchestration/types.js';
import type { TurnResult } from '../orchestration/types.js';
import { RecordedCall, createHarness, createUser } from '../tests/helpers.js';
import { summarizeLatencies } from '../observability/logStore.js';
import {
  CATEGORIES, CategoryKey, DATASET_VERSION, FAILURE_CLASSES, FailureClass, RecordMatch, Scenario, TurnSpec, World
} from './dsl.js';

/**
 * Conversation benchmark — runner.
 *
 * Runs every scenario as a complete conversation against the real orchestrator. Each
 * scenario gets an empty store and its own student, so the order of scenarios never
 * changes a result. A failed expectation is labelled with a root-cause class.
 */

export interface Failure {
  scenario: string;
  category: CategoryKey;
  name: string;
  /** 1-based turn number; 0 = setup / end-of-conversation check. */
  turn: number;
  said: string;
  check: string;
  expected: string;
  actual: string;
  class: FailureClass;
}

export interface ScenarioResult {
  id: string;
  category: CategoryKey;
  name: string;
  negative: boolean;
  mode: 'deterministic' | 'scripted_models';
  passed: boolean;
  turns: number;
  turnMs: number[];
  modelCalls: number[];
  failures: Failure[];
}

export interface LatencySummary { count: number; p50: number; p95: number; p99: number; max: number; mean: number }

export interface BenchmarkReport {
  dataset_version: string;
  generated_at: string;
  totals: {
    scenarios: number;
    passed: number;
    failed: number;
    pass_rate: number;
    turns: number;
    checks: number;
    negative_scenarios: number;
    turns_asserted_to_change_nothing: number;
    categories: number;
  };
  categories: Array<{
    key: CategoryKey; label: string; scenarios: number; passed: number; negative: number; turns: number; latency: LatencySummary;
  }>;
  latency: { all: LatencySummary; deterministic: LatencySummary; scripted_models: LatencySummary };
  model_calls: { turns_with_models: number; mean_per_turn: number; turns_without_any_call: number; max_per_turn: number };
  failure_classes: Record<FailureClass, number>;
  failures: Failure[];
  scenarios: ScenarioResult[];
}

const CONVERSATION_MARK = 'WHAT YOU CAN AND CANNOT DO IN THIS REPLY';
const RESPONSE_MARK = 'You are the Response Generation Agent';

/**
 * Stand-in for the phrasing model: a faithful one. It restates the verified wording it was
 * given and nothing else, so scenarios can check what Xena says after a multi-step turn.
 */
function faithfulPhrasing(call: RecordedCall): string {
  const content = call.messages.at(-1)?.content || '';
  const block = content.match(/<verified_results>([\s\S]*?)<\/verified_results>/);
  if (!block) return 'Okay.';
  try {
    const parsed = JSON.parse(block[1]) as Array<{ reference_wording?: string }>;
    return parsed.map(r => r.reference_wording || '').filter(Boolean).join('\n\n') || 'Okay.';
  } catch {
    return [...block[1].matchAll(/"reference_wording":\s*("(?:[^"\\]|\\.)*")/g)].map(m => JSON.parse(m[1])).join('\n\n') || 'Okay.';
  }
}

function wipeStore(): void {
  dbService.transact(db => {
    for (const key of Object.keys(db) as Array<keyof typeof db>) {
      if (Array.isArray(db[key])) (db as any)[key] = [];
    }
  });
}

/** Lets background memory work scheduled by a turn (summary, preference learning) finish. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve));
};

function matches(record: any, want: RecordMatch): boolean {
  if (want.title && !want.title.test(String(record.title ?? ''))) return false;
  if (want.date && record.date !== want.date) return false;
  if (want.time && String(record.time ?? '').slice(0, 5) !== want.time) return false;
  if (want.location && !want.location.test(String(record.location ?? ''))) return false;
  if (want.content && !want.content.test(String(record.content ?? record.text ?? ''))) return false;
  if (want.repeat && record.repeat !== want.repeat) return false;
  return true;
}

function describeMatch(want: RecordMatch): string {
  return Object.entries(want).map(([k, v]) => `${k}=${v}`).join(', ');
}

function brief(records: any[]): string {
  if (records.length === 0) return '(none)';
  return records.map(r => `[${r.title ?? ''}${r.content ? ` ${String(r.content).slice(0, 60)}` : ''} ${r.date ?? ''} ${String(r.time ?? '').slice(0, 5)}]`.replace(/\s+/g, ' ')).join(' ');
}

const asArray = <T>(value: T | T[] | undefined): T[] => value === undefined ? [] : Array.isArray(value) ? value : [value];

export interface RunOptions {
  /** Run only scenarios whose id or category starts with one of these. */
  only?: string[];
  /** Print every turn as it runs (used while writing scenarios). */
  dump?: boolean;
}

async function runScenario(scenario: Scenario, options: RunOptions): Promise<ScenarioResult> {
  wipeStore();
  const savedEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(scenario.env || {})) {
    savedEnv[key] = process.env[key];
    process.env[key] = value;
  }
  resetAIConfig();

  const mode = scenario.models || 'none';
  const h = createHarness({ models: mode, classify: scenario.classify });
  let replyIndex = 0;
  const replies = scenario.replies || [];
  const scripted = (call: RecordedCall): string => {
    if (call.system.startsWith(RESPONSE_MARK)) return faithfulPhrasing(call);
    if (call.system.includes(CONVERSATION_MARK)) {
      if (replies.length === 0) return 'Okay.';
      return replies[Math.min(replyIndex++, replies.length - 1)];
    }
    return 'Earlier, the student talked with Xena about their studies.';
  };
  h.gemini.textReply = scripted;
  h.anthropic.textReply = scripted;
  if (scenario.fail?.gemini) h.gemini.failWith = scenario.fail.gemini;
  if (scenario.fail?.anthropic) h.anthropic.failWith = scenario.fail.anthropic;

  const user = createUser('bench');
  const allCalls = () => [...h.gemini.calls, ...h.anthropic.calls];
  const world: World = {
    h,
    user,
    newUser: (label = 'other') => createUser(label),
    state: (id = user) => conversationStateStore.get(id, dbService.getOrCreateConversation(id).id),
    reminders: (id = user) => dbService.getReminders(id),
    events: (id = user) => dbService.getEvents(id),
    vault: (id = user) => dbService.getMemoryVaultItems(id),
    plans: (id = user) => dbService.getPlans(id),
    conversationCalls: () => allCalls().filter(c => c.system.includes(CONVERSATION_MARK)),
    classifierCalls: () => allCalls().filter(c => c.schemaName === 'IntentClassification'),
    turnCalls: [],
    vars: {}
  };

  const result: ScenarioResult = {
    id: scenario.id, category: scenario.category, name: scenario.name, negative: Boolean(scenario.negative),
    mode: mode === 'none' ? 'deterministic' : 'scripted_models',
    passed: true, turns: scenario.turns.length, turnMs: [], modelCalls: [], failures: []
  };
  const fail = (turn: number, said: string, check: string, expected: string, actual: string, cls: FailureClass) => {
    result.failures.push({ scenario: scenario.id, category: scenario.category, name: scenario.name, turn, said, check, expected, actual, class: cls });
  };
  const recordClass: FailureClass = scenario.failureClass || 'tool_execution_failure';
  const intentClass: FailureClass = scenario.failureClass || 'intent_failure';
  const snapshot = () => JSON.stringify([world.reminders(), world.events(), world.vault(), world.plans()]);

  try {
    if (scenario.setup) await scenario.setup(world);
    await settle();

    for (let index = 0; index < scenario.turns.length; index++) {
      const spec: TurnSpec = scenario.turns[index];
      const n = index + 1;
      if (spec.before) await spec.before(world);
      const before = snapshot();
      const callsBefore = h.gemini.calls.length + h.anthropic.calls.length;
      const geminiBefore = h.gemini.calls.length;
      const anthropicBefore = h.anthropic.calls.length;

      const started = performance.now();
      const turn: TurnResult = await h.say(user, spec.say, {
        ...(spec.voice ? { channel: 'voice' as const, messageType: 'voice' as const } : {}),
        ...spec.extra
      });
      result.turnMs.push(performance.now() - started);
      await settle();
      result.modelCalls.push(h.gemini.calls.length + h.anthropic.calls.length - callsBefore);
      world.turnCalls = [...h.gemini.calls.slice(geminiBefore), ...h.anthropic.calls.slice(anthropicBefore)];

      const effectiveIntent = String((turn.legacyIntent as any)?.xena?.intent ?? turn.intent.intent);
      const gate = String((turn.legacyIntent as any)?.xena?.gate ?? '');
      const outcomes = turn.agentResults.map(r => r.outcome);

      if (options.dump) {
        console.log(`  [${scenario.id} #${n}] "${spec.say}"\n      -> intent=${effectiveIntent} gate=${gate} outcomes=${outcomes.join(',') || 'none'} status=${turn.status} pending=${world.state().pending?.intent ?? 'null'}\n      -> reply: ${JSON.stringify(turn.replyText)}\n      -> records: R${brief(world.reminders())} E${brief(world.events())} V${brief(world.vault())} P(${world.plans().length})`);
      }

      if (spec.intent !== undefined && !asArray(spec.intent).includes(effectiveIntent as any)) {
        fail(n, spec.say, 'intent', asArray(spec.intent).join(' | '), effectiveIntent, intentClass);
      }
      if (spec.gate !== undefined && gate !== spec.gate) {
        fail(n, spec.say, 'authorization gate', spec.gate, gate, intentClass);
      }
      if (spec.outcome !== undefined) {
        const actual = outcomes[0] ?? 'none';
        if (actual !== spec.outcome) fail(n, spec.say, 'outcome', spec.outcome, actual, scenario.failureClass || 'agent_delegation_failure');
      }
      if (spec.outcomes !== undefined && outcomes.join(',') !== spec.outcomes.join(',')) {
        fail(n, spec.say, 'outcomes', spec.outcomes.join(','), outcomes.join(',') || 'none', scenario.failureClass || 'agent_delegation_failure');
      }
      for (const pattern of asArray(spec.reply)) {
        if (!pattern.test(turn.replyText)) fail(n, spec.say, 'reply', `matches ${pattern}`, turn.replyText, scenario.failureClass || 'response_generation_failure');
      }
      for (const pattern of asArray(spec.replyNot)) {
        if (pattern.test(turn.replyText)) fail(n, spec.say, 'reply', `does not match ${pattern}`, turn.replyText, scenario.failureClass || 'response_generation_failure');
      }
      const counts: Array<['reminders' | 'events' | 'vault' | 'plans', number | undefined]> = [
        ['reminders', spec.reminders], ['events', spec.events], ['vault', spec.vault], ['plans', spec.plans]
      ];
      for (const [kind, expected] of counts) {
        if (expected === undefined) continue;
        const records = world[kind]();
        if (records.length !== expected) fail(n, spec.say, `${kind} stored`, String(expected), `${records.length} ${brief(records)}`, recordClass);
      }
      if (spec.hasReminder && !world.reminders().some(r => matches(r, spec.hasReminder!))) {
        fail(n, spec.say, 'reminder', describeMatch(spec.hasReminder), brief(world.reminders()), recordClass);
      }
      if (spec.hasEvent && !world.events().some(r => matches(r, spec.hasEvent!))) {
        fail(n, spec.say, 'event', describeMatch(spec.hasEvent), brief(world.events()), recordClass);
      }
      if (spec.hasVault && !world.vault().some(r => matches(r, spec.hasVault!))) {
        fail(n, spec.say, 'vault note', describeMatch(spec.hasVault), brief(world.vault()), recordClass);
      }
      if (spec.pending !== undefined) {
        const actual = world.state().pending?.intent ?? null;
        if (actual !== spec.pending) fail(n, spec.say, 'open request', String(spec.pending), String(actual), scenario.failureClass || 'context_failure');
      }
      if (spec.status !== undefined && turn.status !== spec.status) {
        fail(n, spec.say, 'turn status', spec.status, turn.status, scenario.failureClass || 'provider_failure');
      }
      if (spec.unchanged || scenario.negative) {
        if (snapshot() !== before) {
          fail(n, spec.say, 'no record may change', 'records untouched',
            `R${brief(world.reminders())} E${brief(world.events())} V${brief(world.vault())} P(${world.plans().length})`, intentClass);
        }
        const acted = turn.agentResults.filter(r => r.outcome === 'completed' && MUTATING_INTENTS.has(r.intent));
        if (acted.length > 0) fail(n, spec.say, 'no operation may be reported as done', 'nothing completed', acted.map(r => r.intent).join(','), intentClass);
      }
      if (spec.check) {
        let problem: string | undefined | void;
        try { problem = spec.check(world, turn); } catch (err: any) { problem = `check threw: ${err?.message || err}`; }
        if (problem) fail(n, spec.say, 'scenario check', 'holds', problem, spec.checkClass || scenario.failureClass || 'context_failure');
      }
    }

    if (scenario.after) {
      let problem: string | undefined | void;
      try { problem = scenario.after(world); } catch (err: any) { problem = `check threw: ${err?.message || err}`; }
      if (problem) fail(0, '(end of conversation)', 'final state', 'holds', problem, scenario.afterClass || scenario.failureClass || 'context_failure');
    }
  } catch (err: any) {
    fail(0, '(scenario)', 'runs to the end', 'no exception', String(err?.stack || err).split('\n').slice(0, 3).join(' | '), 'tool_execution_failure');
  } finally {
    try { scenario.cleanup?.(world); } catch { /* cleanup must never mask the result */ }
    await settle();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetAIConfig();
  }

  result.passed = result.failures.length === 0;
  return result;
}

function latency(values: number[]): LatencySummary {
  if (values.length === 0) return { count: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const s = summarizeLatencies(values);
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    count: values.length, p50: round(s.p50), p95: round(s.p95), p99: round(s.p99),
    max: round(Math.max(...values)), mean: round(values.reduce((a, b) => a + b, 0) / values.length)
  };
}

function countChecks(scenarios: Scenario[]): number {
  const keys: Array<keyof TurnSpec> = ['intent', 'outcome', 'outcomes', 'gate', 'reply', 'replyNot', 'reminders', 'events', 'vault', 'plans',
    'hasReminder', 'hasEvent', 'hasVault', 'pending', 'status', 'check'];
  let total = 0;
  for (const s of scenarios) {
    for (const t of s.turns) {
      for (const key of keys) {
        const value = t[key];
        if (value === undefined) continue;
        total += Array.isArray(value) && (key === 'reply' || key === 'replyNot') ? value.length : 1;
      }
      if (t.unchanged || s.negative) total += 2;
    }
    if (s.after) total += 1;
  }
  return total;
}

export async function runBenchmark(scenarios: Scenario[], options: RunOptions = {}): Promise<BenchmarkReport> {
  const selected = options.only?.length
    ? scenarios.filter(s => options.only!.some(prefix => s.id.startsWith(prefix) || s.category === prefix))
    : scenarios;

  // The orchestrator logs recoverable problems (a provider that is down, a tool that
  // failed) to the console. Scenarios provoke those on purpose; keep the output readable.
  const originalWarn = console.warn;
  const originalError = console.error;
  if (!options.dump) {
    console.warn = () => {};
    console.error = () => {};
  }

  const results: ScenarioResult[] = [];
  try {
    for (const scenario of selected) {
      if (options.dump) console.log(`\n${scenario.id} — ${scenario.name}${scenario.negative ? ' [negative]' : ''}`);
      results.push(await runScenario(scenario, options));
    }
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    wipeStore();
  }

  const failures = results.flatMap(r => r.failures);
  const failureClasses = Object.fromEntries(FAILURE_CLASSES.map(c => [c, 0])) as Record<FailureClass, number>;
  for (const f of failures) failureClasses[f.class]++;

  const allMs = results.flatMap(r => r.turnMs);
  const withModels = results.filter(r => r.mode === 'scripted_models');
  const modelCallCounts = withModels.flatMap(r => r.modelCalls);
  const passed = results.filter(r => r.passed).length;

  return {
    dataset_version: DATASET_VERSION,
    generated_at: new Date().toISOString(),
    totals: {
      scenarios: results.length,
      passed,
      failed: results.length - passed,
      pass_rate: results.length ? Math.round((passed / results.length) * 1000) / 10 : 0,
      turns: results.reduce((sum, r) => sum + r.turns, 0),
      checks: countChecks(selected),
      negative_scenarios: results.filter(r => r.negative).length,
      turns_asserted_to_change_nothing: selected.reduce((sum, s) => sum + s.turns.filter(t => t.unchanged || s.negative).length, 0),
      categories: new Set(results.map(r => r.category)).size
    },
    categories: CATEGORIES.map(([key, label]) => {
      const mine = results.filter(r => r.category === key);
      return {
        key, label,
        scenarios: mine.length,
        passed: mine.filter(r => r.passed).length,
        negative: mine.filter(r => r.negative).length,
        turns: mine.reduce((sum, r) => sum + r.turns, 0),
        latency: latency(mine.flatMap(r => r.turnMs))
      };
    }).filter(c => c.scenarios > 0),
    latency: {
      all: latency(allMs),
      deterministic: latency(results.filter(r => r.mode === 'deterministic').flatMap(r => r.turnMs)),
      scripted_models: latency(withModels.flatMap(r => r.turnMs))
    },
    model_calls: {
      turns_with_models: modelCallCounts.length,
      mean_per_turn: modelCallCounts.length ? Math.round((modelCallCounts.reduce((a, b) => a + b, 0) / modelCallCounts.length) * 100) / 100 : 0,
      turns_without_any_call: modelCallCounts.filter(c => c === 0).length,
      max_per_turn: modelCallCounts.length ? Math.max(...modelCallCounts) : 0
    },
    failure_classes: failureClasses,
    failures,
    scenarios: results
  };
}

// ---- Report ----------------------------------------------------------------------------

const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function formatReport(report: BenchmarkReport): string {
  const t = report.totals;
  const lines: string[] = [];
  lines.push('# Xena conversation benchmark');
  lines.push('');
  lines.push(`Dataset version ${report.dataset_version} · generated ${report.generated_at}`);
  lines.push('');
  lines.push('> Generated by `npm run benchmark`. Do not edit by hand.');
  lines.push('');
  lines.push('## What this measures');
  lines.push('');
  lines.push('Each scenario is a whole conversation run against the real orchestrator, agents, tools,');
  lines.push('authorization policy, conversation state and data layer. Only the model providers are');
  lines.push('scripted, so the run needs no API key and repeats exactly.');
  lines.push('');
  lines.push('Consequences worth keeping in mind when reading the numbers:');
  lines.push('');
  lines.push('- **Correctness** of everything Xena decides and does around a model is measured for real.');
  lines.push('- **Model quality is not measured.** Where a scenario needs a model verdict, the verdict is');
  lines.push('  scripted (including deliberately wrong or over-confident ones, to test the safeguards).');
  lines.push('  Live intent accuracy needs `npm run eval:intent` with provider keys.');
  lines.push('- **Latency is orchestration overhead only** (context, policy, tools, storage). It contains no');
  lines.push('  network or model time, so it is a floor, not what a student will experience. The figures');
  lines.push('  come from one run on the machine that generated this file; most of the time is file');
  lines.push('  writes, so they move a lot with disk load and are indicative only.');
  lines.push('');
  lines.push('## Result');
  lines.push('');
  lines.push(`| Scenarios | Passed | Failed | Pass rate | Categories | Turns | Checks | Negative scenarios | Turns asserted to change nothing |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|`);
  lines.push(`| ${t.scenarios} | ${t.passed} | ${t.failed} | ${t.pass_rate}% | ${t.categories} | ${t.turns} | ${t.checks} | ${t.negative_scenarios} | ${t.turns_asserted_to_change_nothing} |`);
  lines.push('');
  lines.push('## By category');
  lines.push('');
  lines.push('| # | Category | Scenarios | Passed | Negative | Turns | p50 ms | p95 ms |');
  lines.push('|---|---|---|---|---|---|---|---|');
  report.categories.forEach(c => {
    const number = CATEGORIES.findIndex(([key]) => key === c.key) + 1;
    lines.push(`| ${number} | ${c.label} | ${c.scenarios} | ${c.passed} | ${c.negative} | ${c.turns} | ${c.latency.p50} | ${c.latency.p95} |`);
  });
  lines.push('');
  lines.push('## Latency per turn (orchestration only, milliseconds)');
  lines.push('');
  lines.push('| Mode | Turns | p50 | p95 | p99 | max | mean |');
  lines.push('|---|---|---|---|---|---|---|');
  const row = (label: string, l: LatencySummary) => `| ${label} | ${l.count} | ${l.p50} | ${l.p95} | ${l.p99} | ${l.max} | ${l.mean} |`;
  lines.push(row('All turns', report.latency.all));
  lines.push(row('Deterministic mode (no model)', report.latency.deterministic));
  lines.push(row('Scripted models', report.latency.scripted_models));
  lines.push('');
  lines.push('## Model calls (scenarios with scripted models)');
  lines.push('');
  const m = report.model_calls;
  lines.push(`- Turns: ${m.turns_with_models}`);
  lines.push(`- Mean model calls per turn: ${m.mean_per_turn} (includes background memory work)`);
  lines.push(`- Turns answered without any model call: ${m.turns_without_any_call}`);
  lines.push(`- Most calls in one turn: ${m.max_per_turn}`);
  lines.push('');
  lines.push('## Failures by root-cause class');
  lines.push('');
  lines.push('| Class | Failed checks |');
  lines.push('|---|---|');
  for (const cls of FAILURE_CLASSES) lines.push(`| ${cls.replace(/_/g, ' ')} | ${report.failure_classes[cls]} |`);
  lines.push('');
  if (report.failures.length === 0) {
    lines.push('No expectation failed in this run.');
  } else {
    lines.push('### Failed expectations');
    lines.push('');
    lines.push('| Scenario | Turn | Student said | Check | Expected | Actual | Class |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const f of report.failures) {
      lines.push(`| ${f.scenario} ${cell(f.name)} | ${f.turn || '–'} | ${cell(clip(f.said, 80))} | ${cell(f.check)} | ${cell(clip(f.expected, 80))} | ${cell(clip(f.actual, 160))} | ${f.class.replace(/_/g, ' ')} |`);
    }
  }
  lines.push('');
  lines.push('## Scenarios');
  lines.push('');
  for (const [key, label] of CATEGORIES) {
    const mine = report.scenarios.filter(s => s.category === key);
    if (mine.length === 0) continue;
    lines.push(`### ${CATEGORIES.findIndex(([k]) => k === key) + 1}. ${label}`);
    lines.push('');
    for (const s of mine) {
      lines.push(`- ${s.passed ? 'PASS' : '**FAIL**'} \`${s.id}\` ${s.name}${s.negative ? ' _(negative)_' : ''} — ${s.turns} turn${s.turns === 1 ? '' : 's'}${s.mode === 'scripted_models' ? ', scripted models' : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
