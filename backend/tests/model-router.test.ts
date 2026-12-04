import './setup.js';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ScriptedProvider, classification, createHarness, createUser, remindersOf, tomorrow } from './helpers.js';
import { AllModelsFailedError, ModelRouter } from '../orchestration/ModelRouter.js';
import { getAIConfig, resetAIConfig } from '../providers/modelConfig.js';
import type { ModelProvider } from '../providers/types.js';
import { clearLogBuffers, recentLogs } from '../observability/logStore.js';
import { buildMetricsSnapshot } from '../observability/RequestTrace.js';
import { dbService } from '../server/db.js';
import { claimsCompletedAction } from '../agents/truthGuard.js';

function routerWith(gemini: ScriptedProvider, anthropic: ScriptedProvider): ModelRouter {
  return new ModelRouter(new Map<string, ModelProvider>([['gemini', gemini], ['anthropic', anthropic]]));
}

const request = { system: 'sys', messages: [{ role: 'user' as const, content: 'hello' }] };

describe('model router', () => {
  beforeEach(() => {
    resetAIConfig();
    clearLogBuffers();
  });

  test('model identifiers come from configuration, not from code', () => {
    process.env.GEMINI_MODEL_FAST = 'gemini-custom-fast';
    process.env.ANTHROPIC_MODEL_COMPLEX = 'claude-custom-complex';
    resetAIConfig();
    try {
      const config = getAIConfig();
      assert.equal(config.routes.intent_classification[0].model, 'gemini-custom-fast');
      assert.equal(config.routes.complex_planning[0].model, 'claude-custom-complex');
    } finally {
      delete process.env.GEMINI_MODEL_FAST;
      delete process.env.ANTHROPIC_MODEL_COMPLEX;
      resetAIConfig();
    }
  });

  test('a route can be overridden per task from the environment', () => {
    process.env.XENA_ROUTE_SUMMARIZATION = 'anthropic:claude-x, gemini:gemini-y';
    resetAIConfig();
    try {
      assert.deepEqual(
        getAIConfig().routes.summarization.map(c => `${c.provider}:${c.model}`),
        ['anthropic:claude-x', 'gemini:gemini-y']
      );
    } finally {
      delete process.env.XENA_ROUTE_SUMMARIZATION;
      resetAIConfig();
    }
  });

  test('fast tasks go to Gemini; complex reasoning goes to Claude', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    const router = routerWith(gemini, anthropic);

    const fast = await router.generateText('intent_classification', request);
    assert.equal(fast.provider, 'gemini');
    assert.equal(fast.model, getAIConfig().models.gemini.fast);
    assert.equal(fast.fallbackIndex, 0);

    const complex = await router.generateText('complex_planning', request);
    assert.equal(complex.provider, 'anthropic');
    assert.equal(complex.model, getAIConfig().models.anthropic.complex);
    assert.equal(anthropic.calls.length, 1);
  });

  test('Gemini unavailable -> falls back to the configured Claude model', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.failWith = 'overloaded';
    const router = routerWith(gemini, anthropic);

    const result = await router.generateText('conversation', request);
    assert.equal(result.provider, 'anthropic');
    assert.equal(result.model, getAIConfig().models.anthropic.fast);
    assert.ok(result.fallbackIndex > 0);
  });

  test('Claude unavailable -> complex tasks fall back to Gemini', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    anthropic.failWith = 'rate_limit';
    const router = routerWith(gemini, anthropic);

    const result = await router.generateText('complex_planning', request);
    assert.equal(result.provider, 'gemini');
    assert.equal(result.model, getAIConfig().models.gemini.advanced);
  });

  test('a provider without credentials is skipped without being called', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    anthropic.configured = false;
    const router = routerWith(gemini, anthropic);

    const result = await router.generateText('complex_planning', request);
    assert.equal(result.provider, 'gemini');
    assert.equal(anthropic.calls.length, 0);
    assert.equal(router.hasModelFor('complex_planning'), true);
  });

  test('all models failing ends in a bounded, typed error — never a retry loop', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.failWith = 'server';
    anthropic.failWith = 'server';
    const router = routerWith(gemini, anthropic);

    await assert.rejects(() => router.generateText('conversation', request), (err: unknown) => {
      assert.ok(err instanceof AllModelsFailedError);
      return true;
    });
    const attempts = gemini.calls.length + anthropic.calls.length;
    assert.ok(attempts <= getAIConfig().maxAttemptsPerTask, `attempts (${attempts}) must respect the cap`);
    assert.ok(attempts >= 2, 'more than one candidate was tried');
  });

  test('nothing configured -> immediate "none available", no call made', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.configured = false;
    anthropic.configured = false;
    const router = routerWith(gemini, anthropic);
    assert.equal(router.hasModelFor('conversation'), false);
    await assert.rejects(() => router.generateText('conversation', request), (err: unknown) => {
      assert.ok(err instanceof AllModelsFailedError);
      assert.equal((err as AllModelsFailedError).noneAvailable, true);
      return true;
    });
  });

  test('a quota or auth failure opens the circuit: the model is not called again', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    const fastModel = getAIConfig().models.gemini.fast;
    gemini.failWith = call => (call.model === fastModel ? 'quota_exhausted' : undefined);
    const router = routerWith(gemini, anthropic);

    const first = await router.generateText('intent_classification', request);
    assert.equal(first.model, getAIConfig().models.gemini.standard);
    const callsToFastAfterFirst = gemini.calls.filter(c => c.model === fastModel).length;
    assert.equal(callsToFastAfterFirst, 1);

    await router.generateText('intent_classification', request);
    assert.equal(gemini.calls.filter(c => c.model === fastModel).length, 1, 'the exhausted model is skipped while its circuit is open');
    assert.equal(router.isCircuitOpen({ provider: 'gemini', model: fastModel }), true);
  });

  test('a transient failure is retried once on the same model before falling back', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    let failures = 0;
    gemini.failWith = () => (failures++ === 0 ? 'network' : undefined);
    const router = routerWith(gemini, anthropic);

    const result = await router.generateText('intent_classification', request);
    assert.equal(result.provider, 'gemini');
    assert.equal(result.fallbackIndex, 0);
    assert.equal(result.attempts, 2);
  });

  test('a slow model is cut off by the per-attempt timeout and the next one answers', async () => {
    process.env.XENA_TIMEOUT_INTENT_MS = '500';
    resetAIConfig();
    try {
      const gemini = new ScriptedProvider('gemini');
      const anthropic = new ScriptedProvider('anthropic');
      gemini.delayMs = 5000;
      const router = routerWith(gemini, anthropic);
      const started = Date.now();
      const result = await router.generateText('intent_classification', request);
      assert.equal(result.provider, 'anthropic');
      assert.ok(Date.now() - started < 3000, 'the turn did not wait for the slow model');
      assert.equal(gemini.calls.length, 1, 'a provider that timed out is not tried again on its sibling model');
    } finally {
      delete process.env.XENA_TIMEOUT_INTENT_MS;
      resetAIConfig();
    }
  });

  test('streaming falls back only before any text reached the student', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.failWith = 'overloaded';
    anthropic.textReply = 'From the fallback model.';
    const router = routerWith(gemini, anthropic);

    let streamed = '';
    const result = await router.streamText('conversation', request, chunk => { streamed += chunk; });
    assert.equal(result.provider, 'anthropic');
    assert.equal(streamed, 'From the fallback model.');
  });

  test('structured output that fails schema validation is rejected, then served by a fallback', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.structuredReply = () => ({ wrong: 'shape' });
    anthropic.structuredReply = () => ({ answer: 'ok' });
    const router = routerWith(gemini, anthropic);

    const result = await router.generateStructured('intent_classification', {
      ...request, schema: z.object({ answer: z.string() }), schemaName: 'Probe'
    });
    assert.equal(result.provider, 'anthropic');
    assert.deepEqual(result.data, { answer: 'ok' });
  });

  test('every attempt is recorded with provider, model, latency and tokens', async () => {
    const gemini = new ScriptedProvider('gemini');
    const anthropic = new ScriptedProvider('anthropic');
    gemini.failWith = 'overloaded';
    const router = routerWith(gemini, anthropic);
    await router.generateText('summarization', request);

    const logs = recentLogs<any>('model_usage_logs', 20);
    assert.ok(logs.some(l => l.provider === 'gemini' && l.status === 'error' && l.error_kind === 'overloaded'));
    const success = logs.find(l => l.provider === 'anthropic' && l.status === 'ok');
    assert.ok(success);
    assert.equal(success.task, 'summarization');
    assert.equal(typeof success.latency_ms, 'number');
    assert.equal(success.input_tokens, 120);
    assert.equal(success.output_tokens, 30);
  });
});

describe('multi-agent orchestration — model usage', () => {
  beforeEach(() => {
    resetAIConfig();
    clearLogBuffers();
  });

  test('a greeting costs exactly one fast-model call and no classification', async () => {
    const h = createHarness();
    h.gemini.textReply = 'Hey! How is your day going?';
    const user = createUser();
    const turn = await h.say(user, 'Hello there');
    assert.equal(turn.agent, 'conversation');
    assert.equal(turn.replyText, 'Hey! How is your day going?');
    assert.equal(h.gemini.calls.length, 1);
    assert.equal(h.gemini.calls[0].model, getAIConfig().models.gemini.fast);
    assert.equal(h.anthropic.calls.length, 0, 'Claude is never called for a greeting');
  });

  test('creating a reminder costs one classification call; execution and confirmation are deterministic', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true,
        entities: { title: 'Study CSC305', date: tomorrow(), date_expression: 'tomorrow', time: '18:30', time_expression: '6:30 PM' }
      })
    });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to study CSC305 tomorrow at 6:30 PM.');
    assert.equal(turn.agent, 'reminder');
    assert.equal(remindersOf(user).length, 1);
    assert.equal(h.gemini.calls.length, 1, 'one model call in total');
    assert.equal(h.gemini.calls[0].schemaName, 'IntentClassification');
    assert.equal(h.anthropic.calls.length, 0, 'no Opus call for a simple reminder');
    assert.match(turn.replyText, /Study CSC305/);
  });

  test('complex planning from study data routes to Claude; simple planning does not', async () => {
    const user = createUser();
    dbService.saveStudyTracking(user, {
      subjects: [{ id: 's1', name: 'CSC305', level: 30 }, { id: 's2', name: 'MAT201', level: 80 }],
      normal_exam_date: tomorrow(), hours_per_day: 3
    });

    const h = createHarness({
      classify: () => classification({ intent: 'generate_plan', explicit_action_requested: true, complexity: 'complex', entities: { date: tomorrow(), date_expression: 'tomorrow' } })
    });
    h.anthropic.structuredReply = call => {
      assert.equal(call.schemaName, 'PlanProposal');
      return {
        tasks: [
          { title: 'Revise CSC305 — weak topics', duration_minutes: 120, priority: 'high', fixed_start_time: '', deadline_time: '' },
          { title: 'MAT201 practice set', duration_minutes: 45, priority: 'low', fixed_start_time: '', deadline_time: '' }
        ],
        rationale: 'CSC305 has the lowest confidence, so it gets the most time.'
      };
    };
    const turn = await h.say(user, 'Plan my revision for tomorrow based on my weak subjects.');
    assert.equal(turn.agent, 'planning');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(h.anthropic.callsOf('structured', 'PlanProposal').length, 1);
    assert.equal(h.anthropic.calls[0].model, getAIConfig().models.anthropic.complex);
    const plan = dbService.getPlans(user)[0];
    assert.ok(plan.timeline.some(b => /CSC305/.test(b.title)));

    // A plan where the student supplied the tasks and times needs no advanced reasoning.
    const simple = createHarness({
      classify: () => classification({
        intent: 'generate_plan', explicit_action_requested: true, complexity: 'moderate',
        entities: {
          date: tomorrow(), date_expression: 'tomorrow', available_from: '08:00', available_until: '18:00',
          tasks: [
            { title: 'Study mathematics', duration_minutes: 120, fixed_start_time: '', deadline_time: '', priority: 'unspecified' },
            { title: 'Work on my project', duration_minutes: 180, fixed_start_time: '', deadline_time: '', priority: 'unspecified' }
          ]
        }
      })
    });
    const other = createUser();
    const simpleTurn = await simple.say(other, 'Organize my day tomorrow: study mathematics for two hours and work on my project for three hours, between 8 AM and 6 PM.');
    assert.equal(simpleTurn.agentResults[0].outcome, 'completed');
    assert.equal(simple.anthropic.calls.length, 0, 'no Opus call for a straightforward plan');
  });

  test('Gemini down: classification and conversation continue on Claude', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true,
        entities: { title: 'Call dad', date: tomorrow(), date_expression: 'tomorrow', time: '16:00', time_expression: '4 PM' }
      })
    });
    h.gemini.failWith = 'overloaded';
    const user = createUser();
    const turn = await h.say(user, 'Remind me to call dad tomorrow at 4 PM.');
    assert.equal(turn.intent.source, 'model');
    assert.equal(remindersOf(user).length, 1);
    assert.ok(h.anthropic.callsOf('structured', 'IntentClassification').length >= 1);
  });

  test('every provider down: explicit commands still work, conversation fails gracefully, nothing is falsely confirmed', async () => {
    const h = createHarness();
    h.gemini.failWith = 'server';
    h.anthropic.failWith = 'server';
    const user = createUser();

    const command = await h.say(user, 'Remind me to submit my essay tomorrow at 9 AM.');
    assert.equal(command.intent.source, 'heuristic');
    assert.equal(command.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user).length, 1);

    const chat = await h.say(user, 'Tell me something interesting about volcanoes.');
    assert.equal(chat.status, 'degraded');
    assert.match(chat.replyText, /can't reach my language model|try again/i);
    assert.equal(claimsCompletedAction(chat.replyText), false, 'the failure message claims no completed operation');
    // The conversation is preserved: both user messages and both replies are stored.
    const conversation = dbService.getOrCreateConversation(user);
    assert.equal(dbService.getMessagesForUser(user, conversation.id).length, 4);
  });

  test('the conversation agent cannot claim an action: a false claim is corrected in the same reply', async () => {
    const h = createHarness();
    h.gemini.textReply = "Sure! I've set a reminder for your exam tomorrow at 6 PM.";
    const user = createUser();
    const turn = await h.say(user, 'Tomorrow is going to be stressful honestly.');
    assert.equal(remindersOf(user).length, 0);
    assert.match(turn.replyText, /haven't saved or changed anything/i);
  });

  test('each turn leaves a trace explaining the routing decision, without message content', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true,
        entities: { title: 'Secret thing', date: tomorrow(), date_expression: 'tomorrow', time: '10:00', time_expression: '10 AM' }
      })
    });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to do my secret thing tomorrow at 10 AM.');
    const trace = recentLogs<any>('agent_execution_logs', 5).find(t => t.request_id === turn.requestId);
    assert.ok(trace, 'a trace was written for the turn');
    assert.equal(trace.decision.intent, 'create_reminder');
    assert.equal(trace.decision.agent, 'reminder');
    assert.equal(trace.decision.gate, 'authorized');
    assert.equal(trace.decision.classifier, 'model');
    assert.equal(trace.models[0].task, 'intent_classification');
    assert.equal(trace.tools[0].tool, 'create_reminder');
    assert.equal(trace.tools[0].status, 'ok');
    assert.ok(trace.stages_ms.intent_classification >= 0);
    assert.equal(typeof trace.total_ms, 'number');
    assert.ok(trace.input_tokens > 0, 'token usage is recorded');
    assert.notEqual(trace.user_ref, user, 'the raw user id is never logged');
    assert.doesNotMatch(JSON.stringify(trace), /secret thing/i, 'no message or record content in the trace');

    const metrics = buildMetricsSnapshot();
    assert.ok(metrics.turns >= 1);
    assert.ok(metrics.by_intent.create_reminder >= 1);
  });
});
