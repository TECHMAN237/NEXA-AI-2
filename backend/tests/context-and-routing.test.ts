import './setup.js';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { RecordedCall, classification, createHarness, createUser, eventsOf, remindersOf, tomorrow } from './helpers.js';
import { dbService } from '../server/db.js';
import { conversationStateStore } from '../memory/ConversationStateStore.js';
import { detectTopicSignal, topicTracker } from '../memory/TopicTracker.js';
import { retrieveHistoricalContext } from '../memory/HistoricalRetrieval.js';
import { selectWindow, windowCount } from '../memory/window.js';
import { assessComplexity, conversationTaskFor } from '../orchestration/complexity.js';
import { authorizeAction } from '../orchestration/ActionPolicy.js';
import { getAIConfig, resetAIConfig } from '../providers/modelConfig.js';
import { detectTone } from '../agents/ConversationAgent.js';
import { parseResizeRequests } from '../agents/PlanningAgent.js';
import { clearLogBuffers, recentLogs } from '../observability/logStore.js';
import { buildMetricsSnapshot } from '../observability/RequestTrace.js';
import type { ConversationState, IntentResult } from '../orchestration/types.js';

const isConversationCall = (call: RecordedCall) => call.system.includes('WHAT YOU CAN AND CANNOT DO IN THIS REPLY');

function stateOf(userId: string): ConversationState {
  return conversationStateStore.get(userId, dbService.getOrCreateConversation(userId).id);
}

function intentResult(partial: Partial<IntentResult> = {}): IntentResult {
  return {
    intent: 'conversation', confidence: 0.9, explicitActionRequested: false, requiresClarification: false,
    continuesPending: false, language: 'en', complexity: 'simple', entities: {}, additionalActions: [],
    reasoningSummary: '', source: 'model', ...partial
  };
}

const emptyState = (): ConversationState => ({ conversation_id: 'c', user_id: 'u', pending: null, last_refs: {}, turn_count: 0, updated_at: '' });

describe('topic switching and resumption', () => {
  test('explicit topic markers are recognised in English and French', () => {
    assert.deepEqual(detectTopicSignal("Okay, let's return to my examination."), { shift: 'return', target: 'examination' });
    assert.deepEqual(detectTopicSignal('Back to my reminder'), { shift: 'return', target: 'reminder' });
    assert.equal(detectTopicSignal('Revenons à mon examen')?.shift, 'return');
    assert.equal(detectTopicSignal('By the way, what is the difference between RAM and ROM?')?.shift, 'new');
    assert.equal(detectTopicSignal('Au fait, tu connais Python ?')?.shift, 'new');
    assert.equal(detectTopicSignal('I think mathematics is the hardest one.'), null);
  });

  test('an unfinished request set aside by a new one comes back when the student returns to it', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();

    const ask = await h.say(user, 'Remind me to study chemistry tomorrow.');
    assert.equal(ask.agentResults[0].outcome, 'needs_clarification');

    const other = await h.say(user, 'Register an event called Tech Talk on Friday at 3 PM.');
    assert.equal(other.agentResults[0].outcome, 'completed');
    assert.equal(eventsOf(user).length, 1);
    assert.equal(stateOf(user).pending, null, 'the reminder question is no longer the open question');
    assert.ok(topicTracker.suspended(stateOf(user)).some(t => t.pending?.intent === 'create_reminder'), 'but it is parked, not lost');
    assert.equal(remindersOf(user).length, 0);

    const back = await h.say(user, 'Okay, back to my reminder.');
    assert.match(back.replyText, /back to that/i);
    assert.match(back.replyText, /what time/i, 'the open question is asked again');
    assert.equal(stateOf(user).pending?.intent, 'create_reminder');
    assert.match(stateOf(user).pending?.entities.title || '', /chemistry/i, 'what was already said is kept');

    const done = await h.say(user, '6 PM');
    assert.equal(done.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].time, '18:00');
    assert.equal(remindersOf(user)[0].date, tomorrow());
    assert.equal(remindersOf(user).length, 1);
  });

  test('a discussion is resumed with what the student said about it, even after the window moved on', async () => {
    process.env.XENA_CONTEXT_WINDOW_MESSAGES = '4';
    resetAIConfig();
    try {
      const h = createHarness({
        classify: message => /return to my examination/i.test(message)
          ? classification({ intent: 'conversation', topic: 'examination preparation', topic_shift: 'return' })
          : /RAM and ROM/i.test(message)
            ? classification({ intent: 'general_question', topic: 'RAM vs ROM', topic_shift: 'new' })
            : classification({ intent: 'conversation', topic: 'examination preparation', topic_shift: 'continue', salient_entities: ['CSC305'] })
      });
      h.gemini.textReply = 'Okay.';
      const user = createUser();

      await h.say(user, 'Help me organize my examination preparation, the exam is CSC305 next week.');
      await h.say(user, 'I am not very prepared for the exam, the recursion chapter confuses me.');
      await h.say(user, 'By the way, what is the difference between RAM and ROM?');
      await h.say(user, 'And which one is faster, the RAM I guess?');
      await h.say(user, 'Interesting, thanks.');

      const state = stateOf(user);
      // The digression never reached the classifier (plain question): its label is derived from the words.
      assert.match(topicTracker.active(state)?.label || '', /ram/i);
      assert.ok(topicTracker.suspended(state).some(t => t.label === 'examination preparation'));

      await h.say(user, "Okay, let's return to my examination.");
      const call = h.gemini.calls.filter(isConversationCall).at(-1)!;
      assert.match(call.system, /coming back to an earlier topic: "examination preparation"/);
      assert.match(call.system, /recursion chapter confuses me/, 'the earlier statement is handed back to the model');
      assert.ok(!call.messages.some(m => /recursion chapter/.test(m.content)), 'although it is no longer in the message window');
      assert.equal(topicTracker.active(stateOf(user))?.label, 'examination preparation');
      assert.ok(topicTracker.suspended(stateOf(user)).some(t => /ram/i.test(t.label)), 'the digression is kept as a thread too');
    } finally {
      delete process.env.XENA_CONTEXT_WINDOW_MESSAGES;
      resetAIConfig();
    }
  });

  test('entities the conversation is about are tracked and given to the classifier', async () => {
    let seen = '';
    const h = createHarness({
      classify: (message, call) => {
        seen = call.messages[0].content;
        return classification({ intent: 'conversation', topic: 'CSC305 exam', salient_entities: ['CSC305 exam'] });
      }
    });
    h.gemini.textReply = 'Which subject?';
    const user = createUser();
    await h.say(user, 'I have an examination next week.');
    h.gemini.textReply = 'How prepared do you feel?';
    await h.say(user, 'It is the CSC305 exam.');
    assert.ok(stateOf(user).focus?.some(f => f.value === 'CSC305'), 'the subject code is in focus');

    await h.say(user, 'Not very prepared for that exam.');
    assert.match(seen, /Currently about: .*CSC305/, 'the classifier is told what "that exam" refers to');
    assert.match(seen, /Active topic: CSC305 exam/);
  });
});

describe('context layers', () => {
  test('the short-term window is bounded by tokens as well as by message count', () => {
    const message = (i: number, text: string) => ({ id: `m${i}`, conversation_id: 'c', sender: 'user' as const, text, created_at: '', type: 'text' as const });
    const short = Array.from({ length: 30 }, (_, i) => message(i, `short message ${i}`));
    assert.equal(windowCount(short), getAIConfig().memory.shortTermMessages);

    const long = Array.from({ length: 30 }, (_, i) => message(i, 'x'.repeat(4000)));
    const count = windowCount(long);
    assert.ok(count < getAIConfig().memory.shortTermMessages, 'long messages shrink the window');
    assert.ok(count >= 4, 'but never below a usable minimum');
    assert.equal(selectWindow(long).at(-1)!.id, 'm29', 'the most recent messages are always kept');
  });

  test('historical retrieval returns strongly related earlier statements only', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const other = createUser('other');
    await h.say(user, 'My thesis supervisor is Professor Adeyemi and she wants the draft chapter by March.');
    await h.say(other, 'My thesis supervisor is Doctor Okafor, a completely different person.');
    dbService.createNewConversation(user);
    for (let i = 0; i < 8; i++) await h.say(user, `Unrelated chat number ${i} about football.`);

    const conversation = dbService.getOrCreateConversation(user);
    const window = new Set(selectWindow(dbService.getMessagesForUser(user, conversation.id)).map(m => m.id));

    const found = retrieveHistoricalContext({ userId: user, conversationId: conversation.id, query: 'Who is my thesis supervisor again?', windowMessageIds: window });
    assert.equal(found.length, 1);
    assert.match(found[0].text, /Professor Adeyemi/);
    assert.equal(found[0].sameConversation, false, 'it came from a previous conversation');
    assert.ok(!found.some(s => /Okafor/.test(s.text)), 'another user\'s messages are never retrieved');

    // Sharing one common word is not enough.
    assert.deepEqual(retrieveHistoricalContext({ userId: user, conversationId: conversation.id, query: 'Is football popular in Brazil?', windowMessageIds: window }).filter(s => /thesis/.test(s.text)), []);
    // A statement that does not look back and is not a question retrieves nothing.
    assert.deepEqual(retrieveHistoricalContext({ userId: user, conversationId: conversation.id, query: 'My thesis supervisor is nice.', windowMessageIds: window }), []);
  });

  test('retrieved history reaches the model as delimited data', async () => {
    const h = createHarness({ classify: () => classification({ intent: 'general_question' }) });
    h.gemini.textReply = 'Professor Adeyemi.';
    const user = createUser();
    await createHarness({ models: 'none' }).say(user, 'My thesis supervisor is Professor Adeyemi and she wants the draft chapter by March.');
    dbService.createNewConversation(user);
    await h.say(user, 'Who is my thesis supervisor again?');
    const call = h.gemini.calls.filter(isConversationCall).at(-1)!;
    assert.match(call.system, /<student_records>[\s\S]*EARLIER STATEMENTS BY THE STUDENT[\s\S]*Professor Adeyemi[\s\S]*<\/student_records>/);
  });
});

describe('adaptive model routing', () => {
  beforeEach(() => {
    clearLogBuffers();
  });

  test('requests are classified into complexity levels 0-4 from observable properties', () => {
    const level = (text: string, result: Partial<IntentResult> = {}, state: ConversationState = emptyState()) =>
      assessComplexity(text, intentResult(result), state, false).level;

    assert.equal(level('Hello!'), 0);
    assert.equal(level('Thanks a lot'), 0);
    assert.equal(level('What is photosynthesis?', { intent: 'general_question' }), 1);
    assert.equal(level('Remind me to call dad tomorrow at 4 PM.', { intent: 'create_reminder' }), 1);
    assert.equal(level('Why did you put that one first?', { intent: 'general_question' }), 2);
    assert.equal(level('At 9.', { intent: 'create_reminder', continuesPending: true }), 2);
    assert.equal(level('Plan my day', {
      intent: 'generate_plan',
      entities: { tasks: [{ title: 'a' }, { title: 'b' }, { title: 'c' }] }
    }), 3);
    assert.equal(level('Compare both approaches but only if the deadline is before Friday, unless the lab is closed.', { intent: 'general_question' }), 3);
    assert.equal(level('Plan it', {
      intent: 'generate_plan', complexity: 'complex',
      entities: { tasks: Array.from({ length: 7 }, (_, i) => ({ title: `t${i}` })) }
    }), 4);
  });

  test('each level maps to the cheapest model that suits it', () => {
    assert.equal(conversationTaskFor(0, intentResult(), 'Hello!'), 'simple_conversation');
    assert.equal(conversationTaskFor(1, intentResult({ intent: 'general_question' }), 'What is photosynthesis?'), 'conversation');
    assert.equal(conversationTaskFor(2, intentResult({ intent: 'general_question' }), 'Why did you put that one first?'), 'conversation');
    assert.equal(conversationTaskFor(3, intentResult({ intent: 'general_question' }), 'Explain why merge sort beats quicksort here.'), 'complex_reasoning');
    // A level-3 planning discussion that is not a reasoning question stays on the default model.
    assert.equal(conversationTaskFor(3, intentResult({ intent: 'conversation' }), 'So I have maths, physics and chemistry to do.'), 'conversation');
  });

  test('a greeting uses the fast model; a contextual follow-up uses the default model; neither touches Claude', async () => {
    const h = createHarness({ classify: () => classification({ intent: 'general_question', complexity: 'moderate' }) });
    h.gemini.textReply = 'Sure.';
    const user = createUser();
    await h.say(user, 'Hey');
    assert.equal(h.gemini.calls.at(-1)!.model, getAIConfig().models.gemini.fast);
    await h.say(user, 'Hmm, why is that the case for the second one though?');
    assert.equal(h.gemini.calls.filter(isConversationCall).length, 2, 'both turns were answered by a model');
    assert.equal(h.gemini.calls.filter(isConversationCall).at(-1)!.model, getAIConfig().models.gemini.standard);
    assert.equal(h.anthropic.calls.length, 0);
  });

  test('a hard reasoning question is routed to Claude, and to Gemini when Claude is down', async () => {
    const question = 'Explain why a balanced tree keeps lookups fast but only if insertions stay ordered, unless we rebalance, and compare it with a hash map before I decide.';
    const h = createHarness({ classify: () => classification({ intent: 'general_question', complexity: 'complex' }) });
    h.anthropic.textReply = 'Because the height stays logarithmic.';
    const user = createUser();
    const turn = await h.say(user, `${question} It is for my exam tomorrow.`);
    assert.equal(h.anthropic.calls.at(-1)!.model, getAIConfig().models.anthropic.complex);
    assert.equal(turn.replyText, 'Because the height stays logarithmic.');

    const down = createHarness({ classify: () => classification({ intent: 'general_question', complexity: 'complex' }) });
    down.anthropic.failWith = 'overloaded';
    down.gemini.textReply = 'Answer from the fallback.';
    const other = createUser();
    const fallback = await down.say(other, `${question} It is for my exam tomorrow.`);
    assert.equal(fallback.replyText, 'Answer from the fallback.');
    assert.equal(fallback.status, 'ok', 'one provider failing does not degrade the turn');
  });

  test('the trace records complexity level, first-token latency and a failure class', async () => {
    const h = createHarness({ classify: () => classification({ intent: 'conversation' }) });
    h.gemini.textReply = 'Here is a streamed reply for you.';
    const user = createUser();
    let chunks = 0;
    const turn = await h.say(user, 'I am really stressed about my exam tomorrow honestly.', { onChunk: () => { chunks++; } });
    assert.ok(chunks > 1, 'the reply was streamed in pieces');
    const trace = recentLogs<any>('agent_execution_logs', 5).find(t => t.request_id === turn.requestId);
    assert.equal(typeof trace.decision.complexity_level, 'number');
    assert.ok(Array.isArray(trace.decision.complexity_signals));
    assert.equal(typeof trace.first_token_ms, 'number');
    assert.ok(trace.first_token_ms <= trace.total_ms);
    assert.equal(trace.failure_class, 'none');

    const down = createHarness();
    down.gemini.failWith = 'server';
    down.anthropic.failWith = 'server';
    const failed = await down.say(createUser(), 'Tell me about black holes and their accretion disks please.');
    const failedTrace = recentLogs<any>('agent_execution_logs', 5).find(t => t.request_id === failed.requestId);
    assert.equal(failedTrace.failure_class, 'provider_failure');

    const metrics = buildMetricsSnapshot();
    assert.equal(typeof metrics.total.p99, 'number');
    assert.ok(metrics.first_token.count >= 1);
    assert.ok(Object.keys(metrics.by_complexity_level).length >= 1);
    assert.ok(metrics.failures.provider_failure >= 1);
  });
});

describe('action authorization policy', () => {
  const action = { intent: 'create_reminder' as const, explicit: true, entities: {} };

  test('confidence alone never authorizes an operation', () => {
    const verdict = authorizeAction({
      action, classification: intentResult({ intent: 'create_reminder', explicitActionRequested: true, confidence: 1 }),
      text: 'I have to study tomorrow.', continuing: false, acceptedOffer: false
    });
    assert.equal(verdict.decision, 'blocked_not_explicit');
    assert.equal(verdict.rule, 'policy:veto_no_request_phrasing');
  });

  test('the same classification is authorized when the message is a request, a continuation, or an accepted offer', () => {
    const cls = intentResult({ intent: 'create_reminder', explicitActionRequested: true, confidence: 0.9 });
    assert.equal(authorizeAction({ action, classification: cls, text: 'Remind me to study tomorrow at 6.', continuing: false, acceptedOffer: false }).decision, 'authorized');
    assert.equal(authorizeAction({ action, classification: cls, text: 'At 9.', continuing: true, acceptedOffer: false }).decision, 'authorized');
    assert.equal(authorizeAction({ action, classification: cls, text: 'Yes, but at 7.', continuing: false, acceptedOffer: true }).decision, 'authorized');
  });

  test('a request the model is unsure about is confirmed, and reads never need authorization', () => {
    const unsure = intentResult({ intent: 'delete_reminder', explicitActionRequested: true, confidence: 0.4 });
    assert.equal(authorizeAction({ action: { intent: 'delete_reminder', explicit: true, entities: {} }, classification: unsure, text: 'Please delete it', continuing: false, acceptedOffer: false }).decision, 'blocked_low_confidence');
    assert.equal(authorizeAction({ action: { intent: 'list_reminders', explicit: false, entities: {} }, classification: intentResult({ intent: 'list_reminders' }), text: 'what do I have', continuing: false, acceptedOffer: false }).decision, 'not_applicable');
  });

  test('in a language whose phrasing cannot be verified, a request is confirmed unless very confident', () => {
    const spanish = (confidence: number) => authorizeAction({
      action, classification: intentResult({ intent: 'create_reminder', explicitActionRequested: true, confidence, language: 'es' }),
      text: 'Recuérdame estudiar mañana a las 6.', continuing: false, acceptedOffer: false
    }).decision;
    assert.equal(spanish(0.75), 'blocked_low_confidence');
    assert.equal(spanish(0.95), 'authorized');
  });
});

describe('planning follow-ups', () => {
  test('relative edits are parsed by position', () => {
    assert.deepEqual(parseResizeRequests('Make the second activity shorter and give more time to the first one.'), [
      { index: 2, delta_minutes: -30 }, { index: 1, delta_minutes: 30 }
    ]);
    assert.deepEqual(parseResizeRequests('Extend the first block by an hour'), [{ index: 1, delta_minutes: 60 }]);
    assert.deepEqual(parseResizeRequests('Raccourcis la deuxième activité de 15 minutes'), [{ index: 2, delta_minutes: -15 }]);
    assert.deepEqual(parseResizeRequests('I like this plan'), []);
  });

  test('"make the second activity shorter and give more time to the first one" edits the existing plan', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Organize my day tomorrow: study mathematics for 60 minutes and write my essay for 90 minutes, between 8 AM and 1 PM.');
    const before = dbService.getPlans(user)[0];
    const minutes = (time: string) => {
      const [a, b] = time.split(' - ').map(t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)));
      return b - a;
    };
    assert.deepEqual(before.timeline.map(b => minutes(b.time)), [60, 90]);

    const turn = await h.say(user, 'Make the second activity shorter and give more time to the first one.');
    assert.equal(turn.intent.intent, 'update_plan');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const plans = dbService.getPlans(user);
    assert.equal(plans.length, 1, 'the existing plan is modified, not replaced by an unrelated one');
    assert.equal(plans[0].id, before.id);
    assert.deepEqual(plans[0].timeline.map(b => b.title), before.timeline.map(b => b.title));
    assert.deepEqual(plans[0].timeline.map(b => minutes(b.time)), [90, 60]);
    const starts = plans[0].timeline.map(b => b.time.slice(0, 5));
    assert.ok(starts[1] > plans[0].timeline[0].time.slice(8, 13), 'the second block still starts after the first ends');
  });

  test('"Can you explain why you suggested that schedule?" explains the existing plan without building a new one', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Organize my day tomorrow: study mathematics for two hours and prepare my slides for one hour.');
    const before = dbService.getPlans(user)[0];
    const historyBefore = dbService.getDb().notification_history.filter(n => n.user_id === user && n.type === 'PLANNING').length;

    const turn = await h.say(user, 'Can you explain why you suggested that schedule?');
    assert.equal(turn.intent.intent, 'retrieve_plan');
    assert.equal(turn.agentResults[0].outcome, 'answered');
    assert.match(turn.replyText, /reasoning behind your plan/i);
    assert.match(turn.replyText, /order you gave them|Assumed you are available/i);
    const after = dbService.getPlans(user);
    assert.equal(after.length, 1);
    assert.deepEqual(after[0].timeline, before.timeline, 'the plan itself is untouched');
    assert.equal(dbService.getDb().notification_history.filter(n => n.user_id === user && n.type === 'PLANNING').length, historyBefore, 'no plan was generated or changed');
  });
});

describe('natural responses', () => {
  test('tone is read lightly from the message and passed as a hint, never stated', async () => {
    assert.equal(detectTone('I am so stressed about tomorrow'), 'under pressure or worried');
    assert.equal(detectTone("I don't understand recursion at all"), 'confused about something');
    assert.equal(detectTone("J'en ai marre de ce cours"), 'frustrated');
    assert.equal(detectTone('What time is my class?'), undefined);

    const h = createHarness({ classify: () => classification({ intent: 'conversation' }) });
    h.gemini.textReply = 'What part worries you most?';
    const user = createUser();
    await h.say(user, 'I am really worried about my mathematics examination.');
    const call = h.gemini.calls.filter(isConversationCall).at(-1)!;
    assert.match(call.system, /may be under pressure or worried\. Let that inform your tone; do not mention it\./);
    assert.match(call.system, /HOW XENA TALKS/);
    assert.match(call.system, /No filler openers/);
    assert.match(call.system, /If they mix French and English, follow their mix/);
  });

  test('voice replies get the spoken style, chat replies the written one', async () => {
    const h = createHarness({ classify: () => classification({ intent: 'conversation' }) });
    h.gemini.textReply = 'Sounds good.';
    const user = createUser();
    await h.say(user, 'I think I will revise at the library today.', { channel: 'voice' });
    assert.match(h.gemini.calls.filter(isConversationCall).at(-1)!.system, /You are being spoken aloud/);
    await h.say(user, 'I think I will revise at the library today as well.');
    assert.doesNotMatch(h.gemini.calls.filter(isConversationCall).at(-1)!.system, /You are being spoken aloud/);
  });
});
