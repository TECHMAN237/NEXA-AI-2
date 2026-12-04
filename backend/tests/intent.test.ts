import './setup.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  classification, createHarness, createUser, eventsOf, nextWeekday, remindersOf, tomorrow, vaultOf
} from './helpers.js';
import { conversationStateStore } from '../memory/ConversationStateStore.js';
import { dbService } from '../server/db.js';
import { hasExplicitRequestMarker, heuristicClassify, mayNeedClassification } from '../agents/intentHeuristics.js';
import { getZonedNow } from '../utils/timezone.js';
import { TEST_TIMEZONE } from './setup.js';
import type { ConversationState } from '../orchestration/types.js';

const FRIDAY = 5;

function emptyState(): ConversationState {
  return { conversation_id: 'c', user_id: 'u', pending: null, last_refs: {}, turn_count: 0, updated_at: '' };
}

function pendingOf(userId: string) {
  const conversation = dbService.getOrCreateConversation(userId);
  return conversationStateStore.get(userId, conversation.id).pending;
}

// ---------------------------------------------------------------------------------------
// The ten required scenarios, with NO model available (deterministic engine only).
// This is the floor: Xena must already behave correctly when every provider is down.
// ---------------------------------------------------------------------------------------
describe('intent scenarios — deterministic engine (no model reachable)', () => {
  test('1. "I have to study tomorrow." is conversation and creates nothing', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'I have to study tomorrow.');
    assert.equal(turn.intent.intent, 'conversation');
    assert.equal(turn.agent, 'conversation');
    assert.equal(remindersOf(user).length, 0);
    assert.equal(turn.legacyActionResults.length, 0);
  });

  test('2. "Remind me to study tomorrow." asks for the missing time and creates nothing yet', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to study tomorrow.');
    assert.equal(turn.intent.intent, 'create_reminder');
    assert.equal(turn.agentResults[0].outcome, 'needs_clarification');
    assert.deepEqual(turn.agentResults[0].pending?.missing, ['time']);
    assert.match(turn.replyText, /what time/i);
    assert.equal(remindersOf(user).length, 0);
    assert.equal(pendingOf(user)?.intent, 'create_reminder');
  });

  test('2b. answering the clarification completes the reminder', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study tomorrow.');
    const turn = await h.say(user, 'At 6 PM');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const [reminder] = remindersOf(user);
    assert.equal(reminder.date, tomorrow());
    assert.equal(reminder.time, '18:00');
    assert.match(reminder.title, /study/i);
    assert.equal(pendingOf(user), null);
  });

  test('3. "Remind me to study tomorrow at 6 PM." creates the reminder', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to study tomorrow at 6 PM.');
    assert.equal(turn.intent.intent, 'create_reminder');
    assert.equal(turn.agent, 'reminder');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const reminders = remindersOf(user);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].date, tomorrow());
    assert.equal(reminders[0].time, '18:00');
    assert.match(reminders[0].title, /study/i);
    assert.doesNotMatch(reminders[0].title, /remind|tomorrow|6 ?pm/i, 'the title must not be the whole sentence');
    assert.equal(turn.legacyActionResults[0].targetModule, 'Reminder');
    assert.equal(turn.legacyActionResults[0].success, true);
  });

  test('4. "I have an event on Friday." registers nothing and asks whether to', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'I have an event on Friday.');
    assert.equal(eventsOf(user).length, 0);
    assert.equal(remindersOf(user).length, 0);
    assert.equal(turn.agentResults[0]?.outcome, 'offered');
    assert.match(turn.replyText, /would you like me to register/i);
    assert.equal(pendingOf(user)?.kind, 'offer');
  });

  test('4b. saying yes to the offer continues into registration (asking for the name)', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'I have an event on Friday.');
    const yes = await h.say(user, 'Yes please');
    assert.equal(yes.agentResults[0].outcome, 'needs_clarification');
    assert.deepEqual(yes.agentResults[0].pending?.missing, ['title']);
    assert.equal(eventsOf(user).length, 0);
    const named = await h.say(user, "It's called Majestical Night");
    assert.equal(named.agentResults[0].outcome, 'completed');
    assert.equal(eventsOf(user)[0].title, 'Majestical Night');
    assert.equal(eventsOf(user)[0].date, nextWeekday(FRIDAY));
  });

  test('4c. an offer lapses if the student moves on — a later "yes" executes nothing', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'I have an event on Friday.');
    await h.say(user, 'Anyway, I am quite tired today.');
    assert.equal(pendingOf(user), null);
    await h.say(user, 'yes');
    assert.equal(eventsOf(user).length, 0);
  });

  test('5. "Register my event for Friday." starts event creation and asks for the missing name', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Register my event for Friday.');
    assert.equal(turn.intent.intent, 'create_event');
    assert.equal(turn.agent, 'event');
    assert.equal(turn.agentResults[0].outcome, 'needs_clarification');
    assert.deepEqual(turn.agentResults[0].pending?.missing, ['title']);
    assert.equal(eventsOf(user).length, 0);
    assert.equal(remindersOf(user).length, 0, 'an event is never stored as a reminder');
  });

  test('6. "I should probably call my father tomorrow." is conversation and creates nothing', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'I should probably call my father tomorrow.');
    assert.equal(turn.intent.intent, 'conversation');
    assert.equal(remindersOf(user).length, 0);
    assert.equal(eventsOf(user).length, 0);
  });

  test('7. "Remember this in Vault: my exam is next Monday." saves to the Vault', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Remember this in Vault: my exam is next Monday.');
    assert.equal(turn.intent.intent, 'vault_save');
    assert.equal(turn.agent, 'vault');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const vault = vaultOf(user);
    assert.equal(vault.length, 1);
    assert.match(vault[0].content, /my exam is next monday/i);
    assert.equal(remindersOf(user).length, 0, 'a Vault note must not create a reminder');
    assert.equal(dbService.getMemories(user).length, 0, 'Vault content must not leak into learned-preference memory');
  });

  test('8. "What did I ask you to remember?" retrieves from the Vault', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Vault: remember that my department coordinator asked me to submit my application before Friday.');
    await h.say(user, 'Remember this in Vault: my locker code hint is the blue notebook.');
    const all = await h.say(user, 'What did I ask you to remember?');
    assert.equal(all.intent.intent, 'vault_retrieve');
    assert.match(all.replyText, /application/i);
    assert.match(all.replyText, /blue notebook/i);

    const specific = await h.say(user, 'What did I ask you to remember about my application?');
    assert.equal(specific.intent.intent, 'vault_retrieve');
    assert.match(specific.replyText, /submit my application before friday/i);
    assert.doesNotMatch(specific.replyText, /blue notebook/i, 'only the matching note is returned');
  });

  test('9. "Move my reminder to 7 PM." updates the correct existing reminder', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study mathematics tomorrow at 6 PM.');
    const turn = await h.say(user, 'Move my reminder to 7 PM.');
    assert.equal(turn.intent.intent, 'update_reminder');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const reminders = remindersOf(user);
    assert.equal(reminders.length, 1, 'the reminder is updated, not duplicated');
    assert.equal(reminders[0].time, '19:00');
    assert.equal(reminders[0].date, tomorrow());
  });

  test('9b. with several reminders, the named one is updated and the others are untouched', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study mathematics tomorrow at 6 PM.');
    await h.say(user, 'Remind me to call my father tomorrow at 4 PM.');
    const turn = await h.say(user, 'Move my mathematics reminder to 7 PM.');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const maths = remindersOf(user).find(r => /mathematics/i.test(r.title))!;
    const father = remindersOf(user).find(r => /father/i.test(r.title))!;
    assert.equal(maths.time, '19:00');
    assert.equal(father.time, '16:00');
  });

  test('9c. an ambiguous reference is never guessed: Xena asks which one', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study mathematics tomorrow at 6 PM.');
    await h.say(user, 'Remind me to call my father tomorrow at 4 PM.');
    // Start a fresh exchange so "the last one" is not available as a hint.
    const conversation = dbService.getOrCreateConversation(user);
    conversationStateStore.clear(user, conversation.id);
    const turn = await h.say(user, 'Delete my reminder.');
    assert.equal(turn.agentResults[0].outcome, 'needs_clarification');
    assert.equal(remindersOf(user).length, 2);
    const answer = await h.say(user, 'the second one');
    assert.equal(answer.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user).length, 1);
  });

  test('10. "Actually, make that Friday instead." resolves the previous context before updating', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study tomorrow at 6 PM.');
    const turn = await h.say(user, 'Actually, make that Friday instead.');
    assert.equal(turn.intent.intent, 'update_reminder');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const reminders = remindersOf(user);
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].date, nextWeekday(FRIDAY));
    assert.equal(reminders[0].time, '18:00', 'only the date changes');
  });

  test('10b. the same correction applies to an event when an event was the last thing handled', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Register an event called Tech Talk on Sunday at 3 PM.');
    assert.equal(eventsOf(user).length, 1);
    const turn = await h.say(user, 'Actually, make that Friday instead.');
    assert.equal(turn.intent.intent, 'update_event');
    assert.equal(eventsOf(user)[0].date, nextWeekday(FRIDAY));
    assert.equal(remindersOf(user).length, 0);
  });
});

// ---------------------------------------------------------------------------------------
// Heuristic building blocks
// ---------------------------------------------------------------------------------------
describe('intent heuristics', () => {
  const now = getZonedNow(TEST_TIMEZONE);

  test('statements, hedges and mentions carry no request marker', () => {
    for (const sentence of [
      'I have to study tomorrow.',
      'I will probably study at 6 PM.',
      'I should probably call my father tomorrow.',
      'I have an event on Friday.',
      'My exam is on Monday and I am stressed.',
      'Tomorrow is going to be a long day.',
      'Je dois réviser demain.',
      "J'ai un événement vendredi."
    ]) {
      assert.equal(hasExplicitRequestMarker(sentence), false, sentence);
    }
  });

  test('direct requests carry a request marker', () => {
    for (const sentence of [
      'Remind me to study tomorrow at 6 PM.',
      'Register my event for Friday.',
      'Can you set a reminder for 5 PM?',
      'Please add an event on Sunday.',
      'I want you to remind me to call dad.',
      "I'd like to create a reminder for tomorrow.",
      'Move my reminder to 7 PM.',
      'Actually, make that Friday instead.',
      'Delete my reminder for tomorrow.',
      'Vault: my passport is in the blue drawer.',
      'Organize my day.',
      'Rappelle-moi de réviser demain à 18h.',
      'Peux-tu enregistrer mon événement pour vendredi ?'
    ]) {
      assert.equal(hasExplicitRequestMarker(sentence), true, sentence);
    }
  });

  test('plain conversation skips classification; anything app-related does not', () => {
    const state = emptyState();
    assert.equal(mayNeedClassification('How are you doing today?', state, 'en'), false);
    assert.equal(mayNeedClassification('That makes sense, thanks a lot!', state, 'en'), false);
    assert.equal(mayNeedClassification('I have to study tomorrow.', state, 'en'), false);
    assert.equal(mayNeedClassification('Can you explain photosynthesis to me?', state, 'en'), false);
    assert.equal(mayNeedClassification('Remind me to study tomorrow.', state, 'en'), true);
    assert.equal(mayNeedClassification('Organize my day please', state, 'en'), true);
    // A short follow-up to a record Xena just handled is classified even without a keyword.
    assert.equal(mayNeedClassification('Move it to 7 PM', { ...state, last_kind: 'reminder' }, 'en'), true);
    assert.equal(mayNeedClassification('I have an event on Friday.', state, 'en'), true);
    // A language the heuristics do not cover always goes to the classifier.
    assert.equal(mayNeedClassification('Recuérdame estudiar mañana', state, 'es'), true);
  });

  test('capability questions are not commands', () => {
    assert.equal(heuristicClassify('Can you create reminders?', emptyState(), now).intent, 'general_question');
  });

  test('French commands are understood', () => {
    const result = heuristicClassify('Rappelle-moi de réviser demain à 18h30.', emptyState(), now);
    assert.equal(result.intent, 'create_reminder');
    assert.equal(result.entities.time, '18:30');
    assert.equal(result.entities.date, tomorrow());
    assert.equal(result.language, 'fr');
  });

  test('notification lead times are extracted when asked for', () => {
    const result = heuristicClassify('Remind me to study CSC305 tomorrow at 6:30 PM, notify me 1 hour before and 30 minutes before.', emptyState(), now);
    assert.equal(result.intent, 'create_reminder');
    assert.deepEqual(result.entities.notificationOffsetsMinutes?.slice().sort((a, b) => a - b), [30, 60]);
  });
});

// ---------------------------------------------------------------------------------------
// With a model: the classification is used, but it can never override the explicit-request rule.
// ---------------------------------------------------------------------------------------
describe('intent scenarios — model classification', () => {
  test('a model classification with entities drives the reminder agent', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true, confidence: 0.97,
        entities: { title: 'Study CSC305', date: tomorrow(), date_expression: 'tomorrow', time: '18:30', time_expression: '6:30 PM' }
      })
    });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to study CSC305 tomorrow at 6:30 PM.');
    assert.equal(turn.intent.source, 'model');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].title, 'Study CSC305');
    assert.equal(remindersOf(user)[0].time, '18:30');
  });

  test('VETO: a model that wrongly reports an explicit request cannot create a record', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true, confidence: 0.99,
        entities: { title: 'Study', date: tomorrow(), time: '18:00' }
      })
    });
    const user = createUser();
    // This statement mentions an exam, so it reaches the model — which answers wrongly.
    const turn = await h.say(user, 'I have an exam tomorrow at 6 PM.');
    assert.equal(h.gemini.callsOf('structured', 'IntentClassification').length, 1, 'the model was consulted');
    assert.equal(remindersOf(user).length, 0, 'no reminder may be created from a statement');
    assert.equal(turn.agentResults[0].outcome, 'offered');
    assert.equal((turn.legacyIntent.xena as any).gate, 'blocked_not_explicit');
  });

  test('TRIAGE: a plain statement never even reaches the classifier', async () => {
    const h = createHarness({
      classify: () => classification({ intent: 'create_reminder', explicit_action_requested: true, entities: { title: 'Study', date: tomorrow(), time: '18:00' } })
    });
    const user = createUser();
    const turn = await h.say(user, 'I have to study tomorrow.');
    assert.equal(h.gemini.callsOf('structured').length, 0, 'no classification call for plain conversation');
    assert.equal(turn.intent.source, 'fast_path');
    assert.equal(remindersOf(user).length, 0);
  });

  test('a low-confidence action is confirmed first, not executed', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'delete_reminder', explicit_action_requested: true, confidence: 0.4,
        entities: { target_title: 'study' }
      })
    });
    // Disable escalation so the low-confidence result reaches the gate unchanged.
    process.env.XENA_INTENT_ESCALATION = 'false';
    const { resetAIConfig } = await import('../providers/modelConfig.js');
    resetAIConfig();
    try {
      const user = createUser();
      await createHarness({ models: 'none' }).say(user, 'Remind me to study tomorrow at 6 PM.');
      const turn = await h.say(user, 'Please delete the study thing, I think');
      assert.equal(remindersOf(user).length, 1, 'nothing is deleted on a low-confidence classification');
      assert.equal(turn.agentResults[0].outcome, 'offered');
      assert.equal(pendingOf(user)?.kind, 'confirmation');
    } finally {
      delete process.env.XENA_INTENT_ESCALATION;
      resetAIConfig();
    }
  });

  test('the parser, not the model, resolves dates the student actually wrote', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_reminder', explicit_action_requested: true,
        // The model got the calendar arithmetic wrong; the student's own words win.
        entities: { title: 'Submit report', date: '2020-01-01', date_expression: 'tomorrow', time: '09:00', time_expression: '9 AM' }
      })
    });
    const user = createUser();
    await h.say(user, 'Remind me to submit my report tomorrow at 9 AM.');
    assert.equal(remindersOf(user)[0].date, tomorrow());
  });

  test('an ambiguous hour is asked about, never guessed', async () => {
    const h = createHarness({
      classify: (message) => message.includes('evening')
        ? classification({ intent: 'create_reminder', explicit_action_requested: true, continues_pending_request: true })
        : classification({
            intent: 'create_reminder', explicit_action_requested: true,
            entities: { title: 'Call the dean', date: tomorrow(), date_expression: 'tomorrow', time: '15:00', time_expression: 'at 3' }
          })
    });
    const user = createUser();
    const ask = await h.say(user, 'Remind me to call the dean tomorrow at 3.');
    assert.equal(ask.agentResults[0].outcome, 'needs_clarification');
    assert.equal(remindersOf(user).length, 0);
    const done = await h.say(user, 'In the evening');
    assert.equal(done.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].time, '15:00');
  });

  test('several operations in one message are each executed by their own agent', async () => {
    const h = createHarness({
      classify: () => classification({
        intent: 'create_event', explicit_action_requested: true,
        entities: { title: 'Majestical Night', date: nextWeekday(0), date_expression: 'Sunday', time: '15:00', time_expression: '3 PM' },
        additional_actions: [{
          intent: 'vault_save', explicit_action_requested: true,
          entities: { ...classification().entities, content: 'Tickets for Majestical Night are in my desk drawer' }
        }]
      })
    });
    const user = createUser();
    const turn = await h.say(user, 'Register Majestical Night on Sunday at 3 PM and save in my vault that the tickets are in my desk drawer.');
    assert.deepEqual(turn.agentResults.map(r => r.agent), ['event', 'vault']);
    assert.equal(eventsOf(user).length, 1);
    assert.equal(vaultOf(user).length, 1);
    assert.equal(remindersOf(user).length, 0);
  });
});
