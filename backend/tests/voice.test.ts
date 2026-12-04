import './setup.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classification, createHarness, createUser, eventsOf, remindersOf, tomorrow, vaultOf } from './helpers.js';
import { dbService } from '../server/db.js';
import { extractTimeFromText } from '../utils/timeUtils.js';
import { extractExplicitDateFromText } from '../utils/reminderParser.js';
import { getZonedNow, addDays } from '../utils/timezone.js';
import { TEST_TIMEZONE } from './setup.js';

/**
 * Voice is an input method, not an intent. These tests drive the orchestrator through the
 * voice channel with text as it arrives from speech-to-text. (Audio transcription itself
 * is performed by the Gemini audio model and cannot be exercised without credentials.)
 */

const voice = { channel: 'voice' as const, messageType: 'voice' as const };

describe('voice channel', () => {
  test('speaking never implies an action: spoken statements create nothing', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    for (const utterance of [
      'I have to study tomorrow',
      'um I will probably study at six pm',
      'I should probably call my father tomorrow',
      'tomorrow is going to be a really long day'
    ]) {
      const turn = await h.say(user, utterance, voice);
      assert.equal(turn.legacyActionResults.length, 0, utterance);
    }
    assert.equal(remindersOf(user).length, 0);
    assert.equal(eventsOf(user).length, 0);
    assert.equal(vaultOf(user).length, 0);
  });

  test('a spoken command works exactly like a typed one', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'remind me to study tomorrow at six thirty p.m.', voice);
    assert.equal(turn.intent.intent, 'create_reminder');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].date, tomorrow());
    assert.equal(remindersOf(user)[0].time, '18:30');
  });

  test('spoken dates and times are understood', () => {
    const now = getZonedNow(TEST_TIMEZONE);
    assert.equal(extractTimeFromText('at six thirty p.m.'), '18:30');
    assert.equal(extractTimeFromText('at 4 pm'), '16:00');
    assert.equal(extractTimeFromText('at noon'), '12:00');
    assert.equal(extractTimeFromText('at 8 in the morning'), '08:00');
    assert.equal(extractTimeFromText('à 18h30'), '18:30');
    assert.equal(extractExplicitDateFromText('tomorrow', now.wallClock).date, addDays(now.date, 1));
    assert.equal(extractExplicitDateFromText('the day after tomorrow', now.wallClock).date, addDays(now.date, 2));
    assert.equal(extractExplicitDateFromText('demain', now.wallClock).date, addDays(now.date, 1));
    // An hour with no AM/PM is flagged as ambiguous rather than guessed.
    assert.match(extractTimeFromText('at 3') || '', /^AMBIGUOUS/);
  });

  test('voice replies are speakable: no Markdown, no list syntax', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'remind me to study maths tomorrow at 6 pm', voice);
    await h.say(user, 'remind me to call my father tomorrow at 4 pm', voice);
    const spoken = await h.say(user, 'what reminders do I have?', voice);
    assert.equal(spoken.intent.intent, 'list_reminders');
    assert.doesNotMatch(spoken.replyText, /\*\*|^- |\n- |#/m);
    assert.match(spoken.replyText, /maths/i);

    const typed = await h.say(user, 'what reminders do I have?');
    assert.match(typed.replyText, /\*\*/, 'the chat channel may use Markdown for the same data');
  });

  test('a voice conversation keeps its thread across turns', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const ask = await h.say(user, 'remind me to submit my assignment tomorrow', voice);
    assert.equal(ask.agentResults[0].outcome, 'needs_clarification');
    const done = await h.say(user, 'at nine in the morning', voice);
    assert.equal(done.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].time, '09:00');

    const correction = await h.say(user, 'actually make that ten in the morning', voice);
    assert.equal(correction.intent.intent, 'update_reminder');
    assert.equal(remindersOf(user).length, 1);
    assert.equal(remindersOf(user)[0].time, '10:00');
  });

  test('voice and chat share one conversation: context carries between them', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to revise physics tomorrow at 5 PM.');
    const spoken = await h.say(user, 'move it to seven p.m.', voice);
    assert.equal(spoken.intent.intent, 'update_reminder');
    assert.equal(remindersOf(user)[0].time, '19:00');
    const conversation = dbService.getOrCreateConversation(user);
    const messages = dbService.getMessagesForUser(user, conversation.id);
    assert.deepEqual(messages.map(m => m.type), ['text', 'text', 'voice', 'voice']);
  });

  test('a mis-heard "volt" is treated as the Vault command', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'volt remember that my student card is in my blue backpack', voice);
    assert.equal(turn.intent.intent, 'vault_save');
    assert.match(vaultOf(user)[0].content, /student card is in my blue backpack/i);
  });

  test('the live-audio route can let the orchestrator decide and act without generating the reply', async () => {
    const h = createHarness();
    const user = createUser();
    h.gemini.structuredReply = () => classification({
      intent: 'create_reminder', explicit_action_requested: true,
      entities: { title: 'Call the bursar', date: tomorrow(), date_expression: 'tomorrow', time: '11:00', time_expression: '11 AM' }
    });

    const acted = await h.say(user, 'remind me to call the bursar tomorrow at 11 am', { ...voice, generateReply: false });
    assert.equal(remindersOf(user).length, 1);
    assert.match(acted.replyText, /Call the bursar/, 'a verified confirmation is returned for speech synthesis');
    assert.equal(acted.assistantMessage, null, 'the caller persists the reply once the audio is produced');

    const chat = await h.say(user, 'so how was your day', { ...voice, generateReply: false });
    assert.equal(chat.replyText, '', 'open conversation is left to the live audio model');
    assert.equal(chat.agentResults.length, 0);
    assert.equal(h.gemini.callsOf('text').length + h.gemini.callsOf('stream').length, 0, 'no text reply was generated');
  });

  test('a retried turn with the same client id runs once', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const first = await h.say(user, 'Remind me to print my thesis tomorrow at 8 AM.', { clientTurnId: 'turn-abc' });
    const retry = await h.say(user, 'Remind me to print my thesis tomorrow at 8 AM.', { clientTurnId: 'turn-abc' });
    assert.equal(retry.deduplicated, true);
    assert.equal(retry.requestId, first.requestId);
    assert.equal(remindersOf(user).length, 1);
    const conversation = dbService.getOrCreateConversation(user);
    assert.equal(dbService.getMessagesForUser(user, conversation.id).length, 2, 'the transcript holds the turn once');
  });

  test('two identical requests arriving at the same time are processed once', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const [a, b] = await Promise.all([
      h.say(user, 'Remind me to water the plants tomorrow at 7 AM.'),
      h.say(user, 'Remind me to water the plants tomorrow at 7 AM.')
    ]);
    assert.equal(a.requestId, b.requestId);
    assert.equal(remindersOf(user).length, 1);
  });

  test('French is handled end to end, with French confirmations', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Rappelle-moi de réviser la chimie demain à 18h30.', voice);
    assert.equal(turn.agentResults[0].outcome, 'completed');
    assert.equal(remindersOf(user)[0].time, '18:30');
    assert.match(turn.replyText, /je te rappellerai/i);
    assert.match(turn.replyText, /demain/i);

    const statement = await h.say(user, 'Je dois réviser demain.', voice);
    assert.equal(statement.legacyActionResults.length, 0);
    assert.equal(remindersOf(user).length, 1);
  });
});
