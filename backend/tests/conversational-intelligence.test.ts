import './setup.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classification, createHarness, createUser, eventsOf, nextWeekday, remindersOf, tomorrow, vaultOf } from './helpers.js';
import { dbService } from '../server/db.js';
import { conversationStateStore } from '../memory/ConversationStateStore.js';
import { heuristicClassify, resolveSelfCorrection, spokenTimeToDigits } from '../agents/intentHeuristics.js';
import { getZonedNow } from '../utils/timezone.js';
import { TEST_TIMEZONE } from './setup.js';
import type { ConversationState } from '../orchestration/types.js';

const FRIDAY = 5;

function emptyState(): ConversationState {
  return { conversation_id: 'c', user_id: 'u', pending: null, last_refs: {}, turn_count: 0, updated_at: '' };
}

function stateOf(userId: string): ConversationState {
  return conversationStateStore.get(userId, dbService.getOrCreateConversation(userId).id);
}

describe('conversation vs action', () => {
  const now = getZonedNow(TEST_TIMEZONE);

  test('mentioning, thinking aloud and intending are never commands', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    for (const sentence of [
      'I need to study at 6 PM.',
      'I will probably study at 6 PM.',
      'I should remember to study tomorrow.',
      'I might have an event next week.',
      'I was thinking about organising my week at some point.',
      'My friend told me to set reminders more often.',
      'Reminders are useful I guess.',
      'Tomorrow at 9 I have class.'
    ]) {
      const turn = await h.say(user, sentence);
      assert.equal(turn.agentResults.filter(r => r.outcome === 'completed').length, 0, sentence);
    }
    assert.equal(remindersOf(user).length, 0);
    assert.equal(eventsOf(user).length, 0);
    assert.equal(vaultOf(user).length, 0);
    assert.equal(dbService.getPlans(user).length, 0);
  });

  test('"I really need to remember that…" is offered for the Vault, not saved', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'I really need to remember that my scholarship application closes next month.');
    assert.equal(vaultOf(user).length, 0, 'nothing is saved without authorisation');
    assert.equal(turn.agentResults[0].outcome, 'offered');
    assert.match(turn.replyText, /keep that in your Vault/i);

    const yes = await h.say(user, 'Yes please');
    assert.equal(yes.agentResults[0].outcome, 'completed');
    assert.match(vaultOf(user)[0].content, /scholarship application closes next month/i);
  });

  test('declining the offer leaves everything untouched', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'I really need to remember that my locker code changed.');
    const no = await h.say(user, 'No thanks');
    assert.equal(vaultOf(user).length, 0);
    assert.match(no.replyText, /left everything as it is/i);
    assert.equal(stateOf(user).pending, null);
  });

  test('an imperative "remember that…" is a Vault command', () => {
    assert.equal(heuristicClassify('Remember that my supervisor is Dr. Vance.', emptyState(), now).intent, 'vault_save');
    assert.equal(heuristicClassify('Please remember this: the lab closes at 5.', emptyState(), now).intent, 'vault_save');
    const statement = heuristicClassify('I need to remember that the lab closes at 5.', emptyState(), now);
    assert.equal(statement.intent, 'vault_save');
    assert.equal(statement.explicitActionRequested, false);
  });

  test('"Can you help me organize tomorrow?" opens a planning discussion; "Create a schedule" plans', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const help = await h.say(user, 'Can you help me organize tomorrow?');
    assert.equal(dbService.getPlans(user).length, 0, 'nothing is generated before the tasks are known');
    assert.equal(help.agentResults[0]?.outcome, 'needs_clarification');
    assert.match(help.replyText, /what do you need to get done/i);

    const tasks = await h.say(user, 'Study mathematics for two hours and work on my project for one hour.');
    assert.equal(tasks.agentResults[0].outcome, 'completed');
    const plan = dbService.getPlans(user)[0];
    assert.ok(plan.timeline.some(b => /mathematics/i.test(b.title)));
    assert.equal(remindersOf(user).length, 0);
  });
});

describe('multi-message intent resolution', () => {
  test('a reminder is assembled across five messages, one question at a time', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();

    const t1 = await h.say(user, 'Can you remind me about something?');
    assert.equal(t1.intent.intent, 'create_reminder');
    assert.equal(t1.replyText, 'What should I remind you about?');
    assert.equal(remindersOf(user).length, 0);

    const t2 = await h.say(user, 'My project submission.');
    assert.match(t2.replyText, /^When should I remind you about "My project submission"\?$/);
    assert.equal(remindersOf(user).length, 0);
    assert.equal(stateOf(user).pending?.entities.title, 'My project submission');

    const t3 = await h.say(user, 'Tomorrow morning.');
    assert.match(t3.replyText, /^What time in the morning/);
    assert.equal(remindersOf(user).length, 0, 'not created before every mandatory detail is known');
    assert.equal(stateOf(user).pending?.entities.date, tomorrow());
    assert.equal(stateOf(user).pending?.entities.dayPart, 'morning');

    const t4 = await h.say(user, 'At 9.');
    assert.equal(t4.agentResults[0].outcome, 'completed');
    const [reminder] = remindersOf(user);
    assert.equal(reminder.title, 'My project submission');
    assert.equal(reminder.date, tomorrow());
    assert.equal(reminder.time, '09:00', '"at 9" is read as morning because the student said so earlier');
    assert.equal(stateOf(user).pending, null);
    assert.equal(remindersOf(user).length, 1);
  });

  test('previously supplied details are never asked for again', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to call the registrar.');
    const when = await h.say(user, 'Friday evening');
    assert.doesNotMatch(when.replyText, /remind you about/i);
    assert.match(when.replyText, /What time in the evening/);
    const done = await h.say(user, '7');
    assert.equal(done.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].date, nextWeekday(FRIDAY));
    assert.equal(remindersOf(user)[0].time, '19:00');
  });

  test('"Forget the previous time; use 7 PM instead" changes the pending request, not a new one', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to revise biology tomorrow at 5 PM.');
    const turn = await h.say(user, 'Forget the previous time; use 7 PM instead.');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user).length, 1);
    assert.equal(remindersOf(user)[0].time, '19:00');
  });

  test('a destructive action on an inferred target is confirmed first', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to pay my fees tomorrow at 10 AM.');
    dbService.createNewConversation(user); // no "last record" hint in this conversation
    const ask = await h.say(user, 'Delete my reminder.');
    assert.equal(remindersOf(user).length, 1, 'not deleted before the student confirms which one');
    assert.equal(ask.agentResults[0].outcome, 'needs_clarification');
    assert.match(ask.replyText, /pay my fees/i);
    const yes = await h.say(user, 'Yes');
    assert.equal(yes.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user).length, 0);
  });

  test('a named target is acted on directly', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to pay my fees tomorrow at 10 AM.');
    const turn = await h.say(user, 'Delete my fees reminder.');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user).length, 0);
  });
});

describe('spoken self-correction', () => {
  test('a correction inside one utterance keeps only the final value', () => {
    assert.equal(
      resolveSelfCorrection('Remind me tomorrow... actually no, Friday at around 10 in the morning, to call my supervisor'),
      'Remind me Friday at around 10 in the morning, to call my supervisor'
    );
    assert.equal(
      resolveSelfCorrection('remind me to call mom at 5 pm, I mean at 6 pm'),
      'remind me to call mom at 6 pm'
    );
    // A correction at the start of a message refers to the previous turn: left alone.
    assert.equal(resolveSelfCorrection('Actually, make that Friday instead.'), 'Actually, make that Friday instead.');
    // No competing value before the marker: nothing to drop.
    assert.equal(resolveSelfCorrection('I actually like studying on Friday'), 'I actually like studying on Friday');
    assert.equal(spokenTimeToDigits('half past six pm'), '6:30 pm');
  });

  test('"tomorrow… actually no, Friday at around 10 in the morning" creates exactly one reminder, on Friday', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(
      user,
      'Remind me tomorrow... actually no, Friday at around 10 in the morning, to call my supervisor.',
      { channel: 'voice', messageType: 'voice' }
    );
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const reminders = remindersOf(user);
    assert.equal(reminders.length, 1, 'never two reminders');
    assert.equal(reminders[0].date, nextWeekday(FRIDAY));
    assert.equal(reminders[0].time, '10:00');
    assert.match(reminders[0].title, /call my supervisor/i);
  });
});

describe('model-led conversation that turns into an action', () => {
  test('"Yes, but I want to start with mathematics" accepts the plan Xena offered, using the earlier messages', async () => {
    let classifierSaw = '';
    const h = createHarness({
      classify: (message, call) => {
        // As a real model would: the first two messages are conversation, not requests.
        if (!/^Yes, but/.test(message)) return classification({ intent: 'conversation', topic: 'busy day tomorrow' });
        classifierSaw = call.messages[0].content;
        return classification({
          intent: 'generate_plan', explicit_action_requested: true, complexity: 'moderate',
          topic: 'organising tomorrow', topic_shift: 'continue',
          entities: {
            date: tomorrow(), date_expression: 'tomorrow',
            tasks: [
              { title: 'Study mathematics', duration_minutes: 0, fixed_start_time: '', deadline_time: '', priority: 'high' },
              { title: 'Finish my project', duration_minutes: 0, fixed_start_time: '', deadline_time: '', priority: 'medium' },
              { title: 'Attend a meeting', duration_minutes: 0, fixed_start_time: '', deadline_time: '', priority: 'medium' }
            ]
          }
        });
      }
    });
    const replies = [
      'What do you need to accomplish?',
      'That sounds like a busy day. Do you want us to organize everything into a schedule?'
    ];
    let index = 0;
    h.gemini.textReply = () => replies[Math.min(index++, replies.length - 1)];
    const user = createUser();

    await h.say(user, 'I have a lot of work tomorrow.');
    await h.say(user, 'I need to study mathematics, finish my project and attend a meeting.');
    assert.equal(dbService.getPlans(user).length, 0, 'nothing is planned before the student agrees');
    assert.equal(stateOf(user).open_question?.type, 'offer');
    const classifierCallsBefore = h.gemini.callsOf('structured', 'IntentClassification').length;

    const turn = await h.say(user, 'Yes, but I want to start with mathematics.');
    assert.equal(h.gemini.callsOf('structured', 'IntentClassification').length, classifierCallsBefore + 1,
      'the reply to an offer is classified in context even though it contains no command word');
    assert.match(classifierSaw, /finish my project and attend a meeting/, 'the classifier sees the earlier messages');
    assert.match(classifierSaw, /Do you want us to organize everything into a schedule\?/);
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const plan = dbService.getPlans(user)[0];
    assert.match(plan.timeline[0].title, /mathematics/i, 'mathematics comes first, as asked');
    assert.equal(plan.timeline.filter(b => !/lunch/i.test(b.title)).length, 3);
    assert.equal(stateOf(user).open_question ?? null, null);
  });

  test('an offer made in conversation is not executed by an unrelated later message', async () => {
    const h = createHarness({ classify: () => classification({ intent: 'conversation' }) });
    h.gemini.textReply = 'Would you like me to set a reminder for that?';
    const user = createUser();
    await h.say(user, 'My exam is on Monday and I am a bit stressed.');
    h.gemini.textReply = 'RAM is working memory; ROM holds permanent instructions.';
    await h.say(user, 'What is the difference between RAM and ROM?');
    assert.equal(remindersOf(user).length, 0);
    assert.equal(stateOf(user).open_question ?? null, null, 'the offer lapsed when the student moved on');
  });
});
