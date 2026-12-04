import '../../tests/setup.js';
import { classification } from '../../tests/helpers.js';
import { dbService } from '../../server/db.js';
import { getAIConfig } from '../../providers/modelConfig.js';
import { D, Scenario, World, byMessage, lastMessages, lastSystem, negative, scenario } from '../dsl.js';

/**
 * Categories 6-9: ambiguous requests, multi-message commands, corrections and follow-up
 * questions. These are about understanding a message in the light of the conversation.
 */

/** Runs a few messages before the scenario starts, then opens a fresh conversation. */
const seedThenNewConversation = (...messages: string[]) => async (w: World) => {
  for (const message of messages) await w.h.say(w.user, message);
  dbService.createNewConversation(w.user);
};

const reminder = (w: World, pattern: RegExp) => w.reminders().find(r => pattern.test(String(r.title)));

// ---- 6. Ambiguous requests -------------------------------------------------------------

const ambiguous: Scenario[] = [
  scenario('ambiguous', '"at 3" without AM or PM is asked about, not guessed', [
    { say: 'Remind me to call the dean tomorrow at 3.', outcome: 'needs_clarification', reminders: 0, pending: 'create_reminder', reply: /morning|afternoon|AM|PM/i },
    { say: 'In the afternoon', outcome: 'completed', reminders: 1, hasReminder: { title: /dean/i, date: D.tomorrow, time: '15:00' }, pending: null }
  ]),
  scenario('ambiguous', '"Delete my reminder" with two reminders and no context asks which one', [
    { say: 'Delete my reminder.', intent: 'delete_reminder', outcome: 'needs_clarification', reminders: 2, unchanged: true, reply: [/mathematics/i, /father/i],
      check: w => { w.vars.second = w.state().pending?.options?.[1]?.id; } },
    { say: 'the second one', outcome: 'completed', reminders: 1,
      check: w => w.reminders().some(r => r.id === w.vars.second) ? 'the second option is still there: the wrong reminder was deleted' : undefined }
  ], { setup: seedThenNewConversation('Remind me to study mathematics tomorrow at 6 PM.', 'Remind me to call my father tomorrow at 4 PM.') }),
  scenario('ambiguous', 'Answering "which one?" in French: "le deuxième"', [
    { say: 'Supprime mon rappel.', intent: 'delete_reminder', outcome: 'needs_clarification', reminders: 2, unchanged: true,
      check: w => { w.vars.second = w.state().pending?.options?.[1]?.id; } },
    { say: 'le deuxième', outcome: 'completed', reminders: 1,
      check: w => w.reminders().some(r => r.id === w.vars.second) ? 'the wrong reminder was deleted' : undefined }
  ], { setup: seedThenNewConversation('Rappelle-moi de réviser la chimie demain à 18h.', 'Rappelle-moi d\'appeler maman demain à 16h.') }),
  scenario('ambiguous', '"Move my reminder to 7 PM" with two reminders and no context asks which, then moves only that one', [
    { say: 'Move my reminder to 7 PM.', intent: 'update_reminder', outcome: 'needs_clarification', unchanged: true },
    { say: 'The mathematics one', outcome: 'completed', reminders: 2, hasReminder: { title: /mathematics/i, time: '19:00' },
      check: w => String(reminder(w, /father/i)?.time).startsWith('16:00') ? undefined : 'the other reminder was changed too' }
  ], { setup: seedThenNewConversation('Remind me to study mathematics tomorrow at 6 PM.', 'Remind me to call my father tomorrow at 4 PM.') }),
  scenario('ambiguous', 'Right after creating one, "Delete my reminder" means that one — and is confirmed before deleting', [
    { say: 'Remind me to study mathematics tomorrow at 6 PM.', outcome: 'completed' },
    { say: 'Remind me to call my father tomorrow at 4 PM.', outcome: 'completed', reminders: 2 },
    { say: 'Delete my reminder.', intent: 'delete_reminder', outcome: 'needs_clarification', reminders: 2, unchanged: true, reply: /Delete the reminder "Call my father"/ },
    { say: 'Yes', outcome: 'completed', reminders: 1, hasReminder: { title: /mathematics/i } }
  ]),
  scenario('ambiguous', '"Can you remind me about something?" asks what, and creates nothing yet', [
    { say: 'Can you remind me about something?', intent: 'create_reminder', outcome: 'needs_clarification', reminders: 0, reply: /^What should I remind you about\?$/, pending: 'create_reminder' }
  ]),
  scenario('ambiguous', '"Register my event for Friday" has no name: Xena asks instead of inventing one', [
    { say: 'Register my event for Friday.', intent: 'create_event', outcome: 'needs_clarification', events: 0, pending: 'create_event', replyNot: /Friday"|"my event"/i },
    { say: 'It\'s called Majestical Night', outcome: 'completed', events: 1, hasEvent: { title: /^Majestical Night$/i, date: D.friday }, pending: null },
    // A time on its own, right after: a detail of the event just registered.
    { say: 'At 8 PM', intent: 'update_event', outcome: 'completed', events: 1, reminders: 0, hasEvent: { title: /^Majestical Night$/i, date: D.friday, time: '20:00' } }
  ]),
  negative('ambiguous', 'The same bare "At 8 PM" several turns later is not attached to anything', [
    { say: 'I am really tired today.' },
    { say: 'At 8 PM', events: 1, check: w => String(w.events()[0].time).startsWith('15:00') ? undefined : `the event time is now ${w.events()[0].time}` }
  ], { setup: async w => { await w.h.say(w.user, 'Register an event called Tech Talk on Friday at 3 PM.'); } }),
  scenario('ambiguous', '"Set a reminder for 5" is missing nearly everything', [
    { say: 'Set a reminder for 5.', intent: 'create_reminder', outcome: 'needs_clarification', reminders: 0, pending: 'create_reminder' }
  ]),
  negative('ambiguous', '"Cancel it." with nothing in context deletes nothing', [
    { say: 'Cancel it.', reminders: 1 }
  ], { setup: seedThenNewConversation('Remind me to pay my fees tomorrow at 10 AM.') }),
  negative('ambiguous', '"Change it to Friday." with no record in context changes nothing', [
    { say: 'Change it to Friday.', reminders: 2 }
  ], { setup: seedThenNewConversation('Remind me to pay my fees tomorrow at 10 AM.', 'Remind me to buy a notebook tomorrow at 2 PM.') }),
  scenario('ambiguous', 'A delete the model is unsure about is confirmed first, then done on "Yes"', [
    { say: 'Remind me to study tomorrow at 6 PM.', outcome: 'completed', reminders: 1 },
    { say: 'Please delete the study thing, I think', gate: 'blocked_low_confidence', outcome: 'offered', reminders: 1, unchanged: true },
    { say: 'Yes', outcome: 'completed', reminders: 0 }
  ], {
    models: 'both',
    classify: byMessage([
      [/Remind me to study/i, classification({ intent: 'create_reminder', explicit_action_requested: true, entities: { title: 'Study', date: D.tomorrow, date_expression: 'tomorrow', time: '18:00', time_expression: '6 PM' } })],
      [/delete the study thing/i, classification({ intent: 'delete_reminder', explicit_action_requested: true, confidence: 0.4, entities: { target_reference: 'named', target_title: 'study' } })]
    ], classification())
  }),
  scenario('ambiguous', 'The same unsure delete is dropped on "No"', [
    { say: 'Remind me to study tomorrow at 6 PM.', outcome: 'completed', reminders: 1 },
    { say: 'Please delete the study thing, I think', outcome: 'offered', reminders: 1, unchanged: true },
    { say: 'No', reminders: 1, unchanged: true, pending: null, reply: /left everything as it is/i }
  ], {
    models: 'both',
    classify: byMessage([
      [/Remind me to study/i, classification({ intent: 'create_reminder', explicit_action_requested: true, entities: { title: 'Study', date: D.tomorrow, date_expression: 'tomorrow', time: '18:00', time_expression: '6 PM' } })],
      [/delete the study thing/i, classification({ intent: 'delete_reminder', explicit_action_requested: true, confidence: 0.4, entities: { target_reference: 'named', target_title: 'study' } })]
    ], classification())
  }),
  negative('ambiguous', '"Delete my reminder." when there is none says so honestly', [
    { say: 'Delete my reminder.', intent: 'delete_reminder', outcome: 'not_found', reply: /\S/, replyNot: /\bdeleted\b/i }
  ]),
  scenario('ambiguous', 'A day part in the same sentence settles the hour: "tomorrow evening at 7"', [
    { say: 'Remind me to call the dean tomorrow evening at 7.', outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '19:00' } }
  ])
];

// ---- 7. Multi-message commands ---------------------------------------------------------

const multiMessage: Scenario[] = [
  scenario('multi_message', 'A reminder assembled over four messages, one question at a time', [
    { say: 'Can you remind me about something?', reply: /^What should I remind you about\?$/, reminders: 0 },
    { say: 'My project submission.', reply: /^When should I remind you about "My project submission"\?$/, reminders: 0,
      check: w => w.state().pending?.entities.title === 'My project submission' ? undefined : 'the title was not kept' },
    { say: 'Tomorrow morning.', reply: /^What time in the morning/, reminders: 0,
      check: w => w.state().pending?.entities.date === D.tomorrow && w.state().pending?.entities.dayPart === 'morning' ? undefined : 'date or day part was not kept' },
    { say: 'At 9.', outcome: 'completed', reminders: 1, hasReminder: { title: /^My project submission$/, date: D.tomorrow, time: '09:00' }, pending: null }
  ]),
  scenario('multi_message', 'Details already given are never asked for again', [
    { say: 'Remind me to call the registrar.', outcome: 'needs_clarification' },
    { say: 'Friday evening', reply: /What time in the evening/, replyNot: /remind you about/i, reminders: 0 },
    { say: '7', outcome: 'completed', reminders: 1, hasReminder: { title: /registrar/i, date: D.friday, time: '19:00' } }
  ]),
  scenario('multi_message', 'An event built from a bare command: name, then day and time', [
    { say: 'Register an event.', intent: 'create_event', outcome: 'needs_clarification', events: 0 },
    { say: 'Departmental seminar', events: 0, pending: 'create_event' },
    { say: 'Next Monday at 2 PM', outcome: 'completed', events: 1, hasEvent: { title: /Departmental seminar/i, date: D.monday, time: '14:00' }, pending: null }
  ]),
  scenario('multi_message', '"Save something in my vault" asks what, and stores the answer (not the word "something")', [
    { say: 'Save something in my vault.', intent: 'vault_save', outcome: 'needs_clarification', vault: 0, reply: /What would you like me to keep/i },
    { say: 'My student ID is in the top drawer.', outcome: 'completed', vault: 1, hasVault: { content: /student ID is in the top drawer/i } }
  ]),
  scenario('multi_message', 'A plan: the request first, the tasks in the next message', [
    { say: 'Can you help me organize tomorrow?', outcome: 'needs_clarification', plans: 0, reply: /what do you need to get done/i },
    { say: 'Study mathematics for two hours and work on my project for one hour.', outcome: 'completed', plans: 1, reminders: 0,
      check: w => w.plans()[0].timeline.some((b: any) => /mathematics/i.test(b.title)) ? undefined : 'mathematics is not in the plan' }
  ]),
  scenario('multi_message', 'Time and an advance notice given together in the follow-up', [
    { say: 'Remind me to study CSC305 tomorrow.', outcome: 'needs_clarification', reminders: 0 },
    { say: 'At 6:30 PM, and notify me 30 minutes before.', outcome: 'completed', reminders: 1, hasReminder: { title: /CSC305/i, date: D.tomorrow, time: '18:30' },
      check: w => (w.reminders()[0].notification_offsets_minutes || []).includes(30) ? undefined : `offsets are ${JSON.stringify(w.reminders()[0].notification_offsets_minutes)}` }
  ]),
  negative('multi_message', 'Abandoning half-way ("Never mind") leaves nothing behind', [
    { say: 'Remind me to call the bank.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'Never mind', reminders: 0, pending: null, reply: /left everything as it is/i },
    { say: 'Tomorrow at 9 AM', reminders: 0 }
  ]),
  scenario('multi_message', 'An answer that does not answer the question keeps the question open', [
    { say: 'Remind me to study tomorrow.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'Hmm, let me think.', reminders: 0, pending: 'create_reminder' },
    { say: '6 PM', outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '18:00' } }
  ]),
  scenario('multi_message', 'A hesitation is never taken for the name of the reminder', [
    { say: 'Can you remind me about something?', reply: /^What should I remind you about\?$/, pending: 'create_reminder' },
    { say: 'Hmm, let me think.', reminders: 0, pending: 'create_reminder',
      check: w => w.state().pending?.entities.title ? `"${w.state().pending?.entities.title}" was taken as the title` : undefined },
    { say: 'My scholarship interview', reminders: 0, pending: 'create_reminder' },
    { say: 'Tomorrow at 2 PM', outcome: 'completed', reminders: 1, hasReminder: { title: /scholarship interview/i, date: D.tomorrow, time: '14:00' } }
  ]),
  scenario('multi_message', 'When first, what second: "Set a reminder for tomorrow at 8 AM" then the subject', [
    { say: 'Set a reminder for tomorrow at 8 AM.', intent: 'create_reminder', outcome: 'needs_clarification', reminders: 0, reply: /remind you about/i },
    { say: 'To take my medication', outcome: 'completed', reminders: 1, hasReminder: { title: /take my medication/i, date: D.tomorrow, time: '08:00' } }
  ]),
  scenario('multi_message', 'A mention becomes an event only through the student\'s own answers', [
    { say: 'I have an event on Friday.', outcome: 'offered', events: 0 },
    { say: 'Yes please', events: 0, pending: 'create_event' },
    { say: 'It\'s called Majestical Night', outcome: 'completed', events: 1, hasEvent: { title: /^Majestical Night$/i, date: D.friday } },
    { say: '8 PM', intent: 'update_event', outcome: 'completed', events: 1, hasEvent: { title: /^Majestical Night$/i, date: D.friday, time: '20:00' } }
  ]),
  scenario('multi_message', 'In French, over two messages', [
    { say: 'Rappelle-moi de réviser la chimie.', outcome: 'needs_clarification', reminders: 0, pending: 'create_reminder' },
    { say: 'Demain à 18h', outcome: 'completed', reminders: 1, hasReminder: { title: /chimie/i, date: D.tomorrow, time: '18:00' } }
  ])
];

// ---- 8. Corrections --------------------------------------------------------------------

const corrections: Scenario[] = [
  scenario('corrections', '"Actually, make that Friday instead." moves the reminder just created', [
    { say: 'Remind me to study tomorrow at 6 PM.', outcome: 'completed', reminders: 1 },
    { say: 'Actually, make that Friday instead.', intent: 'update_reminder', outcome: 'completed', reminders: 1, hasReminder: { date: D.friday, time: '18:00' } }
  ]),
  scenario('corrections', 'The same correction after an event moves the event, not a reminder', [
    { say: 'Register an event called Tech Talk on Sunday at 3 PM.', outcome: 'completed', events: 1 },
    { say: 'Actually, make that Friday instead.', intent: 'update_event', outcome: 'completed', events: 1, reminders: 0, hasEvent: { title: /Tech Talk/i, date: D.friday, time: '15:00' } }
  ]),
  scenario('corrections', '"Forget the previous time; use 7 PM instead." changes the existing reminder', [
    { say: 'Remind me to revise biology tomorrow at 5 PM.', outcome: 'completed', reminders: 1 },
    { say: 'Forget the previous time; use 7 PM instead.', outcome: 'completed', reminders: 1, hasReminder: { title: /biology/i, date: D.tomorrow, time: '19:00' } }
  ]),
  scenario('corrections', 'Correcting a request that is still being clarified', [
    { say: 'Remind me to study chemistry tomorrow.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'Actually make it Friday at 6 PM.', outcome: 'completed', reminders: 1, hasReminder: { title: /chemistry/i, date: D.friday, time: '18:00' }, pending: null }
  ]),
  scenario('corrections', 'A correction typed inside the sentence keeps only the final time', [
    { say: 'Remind me to call mom tomorrow at 5 pm, I mean at 6 pm.', outcome: 'completed', reminders: 1, hasReminder: { title: /call mom/i, date: D.tomorrow, time: '18:00' } }
  ]),
  scenario('corrections', '"Actually change it to 11 AM please."', [
    { say: 'Remind me to call the registrar tomorrow at 10 AM.', outcome: 'completed' },
    { say: 'Actually change it to 11 AM please.', outcome: 'completed', reminders: 1, hasReminder: { title: /registrar/i, date: D.tomorrow, time: '11:00' } }
  ]),
  negative('corrections', 'A sentence that starts with "Actually" but corrects nothing changes nothing', [
    'Actually, I think Friday is better for studying.',
    { say: 'No wait, Saturday is probably quieter.', reminders: 0, events: 0 }
  ]),
  scenario('corrections', 'Renaming: "Rename my reminder to Call Jane."', [
    { say: 'Remind me to call John tomorrow at 9 AM.', outcome: 'completed', reminders: 1 },
    { say: 'Rename my reminder to Call Jane.', intent: 'update_reminder', outcome: 'completed', reminders: 1, hasReminder: { title: /^Call Jane$/i, date: D.tomorrow, time: '09:00' } }
  ]),
  scenario('corrections', 'Correcting a Vault note replaces its content instead of adding a second note', [
    { say: 'Vault: my locker code is 4412.', outcome: 'completed', vault: 1 },
    { say: 'Update my vault note about the locker: the code is 4417.', intent: 'vault_update', outcome: 'completed', vault: 1, hasVault: { content: /4417/ },
      check: w => /4412/.test(String(w.vault()[0].content)) ? 'the old code is still in the note' : undefined }
  ]),
  scenario('corrections', 'Two corrections in a row: the last one wins and there is still one reminder', [
    { say: 'Remind me to water the plants tomorrow at 5 PM.', outcome: 'completed' },
    { say: 'Actually make that 7 PM.', outcome: 'completed', hasReminder: { time: '19:00' } },
    { say: 'No wait, 8 PM.', outcome: 'completed', reminders: 1, hasReminder: { title: /plants/i, date: D.tomorrow, time: '20:00' } }
  ]),
  scenario('corrections', 'Correcting an event\'s time: "Sorry, make it 4 PM."', [
    { say: 'Register an event called Lab Demo on Friday at 2 PM.', outcome: 'completed', events: 1 },
    { say: 'Sorry, make it 4 PM.', intent: 'update_event', outcome: 'completed', events: 1, hasEvent: { title: /Lab Demo/i, date: D.friday, time: '16:00' } }
  ]),
  scenario('corrections', 'A correction touches only the record just handled', [
    { say: 'Remind me to print my notes tomorrow at 9 AM.', outcome: 'completed' },
    { say: 'Remind me to email my tutor tomorrow at 10 AM.', outcome: 'completed', reminders: 2 },
    { say: 'Actually make that 11 AM.', outcome: 'completed', reminders: 2, hasReminder: { title: /tutor/i, time: '11:00' },
      check: w => String(reminder(w, /print my notes/i)?.time).startsWith('09:00') ? undefined : 'the earlier reminder was changed' }
  ])
];

// ---- 9. Follow-up questions ------------------------------------------------------------

const followUp: Scenario[] = [
  scenario('follow_up', '"What reminders do I have?" right after creating one', [
    { say: 'Remind me to submit my report tomorrow at 9 AM.', outcome: 'completed' },
    { say: 'What reminders do I have?', intent: 'list_reminders', outcome: 'answered', unchanged: true, reply: [/submit my report/i, /9(?::00)?\s*AM/i] }
  ]),
  scenario('follow_up', 'A dated question lists only that day', [
    { say: 'Remind me to submit my report tomorrow at 9 AM.', outcome: 'completed' },
    { say: `Remind me to visit the dentist on ${D.inDays(9)} at 3 PM.`, outcome: 'completed', reminders: 2 },
    { say: 'What reminders do I have tomorrow?', intent: 'list_reminders', outcome: 'answered', unchanged: true, reply: /submit my report/i, replyNot: /dentist/i }
  ]),
  scenario('follow_up', '"Can you explain why you suggested that schedule?" explains the plan, builds nothing', [
    { say: 'Organize my day tomorrow: study mathematics for two hours and prepare my slides for one hour.', outcome: 'completed', plans: 1 },
    { say: 'Can you explain why you suggested that schedule?', intent: 'retrieve_plan', outcome: 'answered', unchanged: true, plans: 1, reply: /reasoning behind your plan/i }
  ]),
  scenario('follow_up', '"What\'s my plan for tomorrow?" shows the plan that exists', [
    { say: 'Organize my day tomorrow: study mathematics for two hours and prepare my slides for one hour.', outcome: 'completed', plans: 1 },
    { say: 'What\'s my plan for tomorrow?', intent: 'retrieve_plan', outcome: 'answered', unchanged: true, reply: [/mathematics/i, /slides/i] }
  ]),
  scenario('follow_up', '"And where does it happen?" is sent with the question it follows', [
    { say: 'What is photosynthesis?', outcome: 'none', unchanged: true, reply: /^Photosynthesis turns light into chemical energy\.$/ },
    { say: 'And where does it happen?', outcome: 'none', unchanged: true, reply: /^In the chloroplasts\.$/,
      check: w => {
        const sent = lastMessages(w);
        if (!/What is photosynthesis\?/.test(sent)) return 'the earlier question was not sent to the model';
        if (!/Photosynthesis turns light into chemical energy\./.test(sent)) return 'the earlier answer was not sent to the model';
      } }
  ], { models: 'both', classify: () => classification({ intent: 'general_question' }),
       replies: ['Photosynthesis turns light into chemical energy.', 'In the chloroplasts.'] }),
  scenario('follow_up', '"When is it again?" after an event: the model is given the event', [
    { say: 'Register an event called Tech Talk on Friday at 3 PM.', outcome: 'completed', events: 1 },
    { say: 'When is it again?', unchanged: true,
      check: w => /Tech Talk/.test(lastSystem(w)) ? undefined : 'the event did not reach the model', checkClass: 'memory_failure' }
  ], { models: 'both', replies: ['Friday at 3 PM.'],
       classify: byMessage([[/Register an event/i, classification({ intent: 'create_event', explicit_action_requested: true, entities: { title: 'Tech Talk', date: D.friday, date_expression: 'Friday', time: '15:00', time_expression: '3 PM' } })]],
         classification({ intent: 'general_question' })) }),
  scenario('follow_up', 'Vault: everything, then only what concerns one subject', [
    { say: 'Vault: remember that my department coordinator asked me to submit my application before Friday.', outcome: 'completed' },
    { say: 'Remember this in Vault: my locker code hint is the blue notebook.', outcome: 'completed', vault: 2 },
    { say: 'What did I ask you to remember?', intent: 'vault_retrieve', outcome: 'answered', unchanged: true, reply: [/application/i, /blue notebook/i] },
    { say: 'What did I ask you to remember about my application?', intent: 'vault_retrieve', outcome: 'answered', unchanged: true, reply: /application/i, replyNot: /blue notebook/i }
  ]),
  scenario('follow_up', 'A contextual "why" goes to the default model, not the advanced one', [
    { say: 'Hey', unchanged: true },
    { say: 'Hmm, why is that the case for the second one though?', unchanged: true,
      check: w => {
        if (w.h.anthropic.calls.length !== 0) return 'the advanced model was used for a simple follow-up';
        const model = w.conversationCalls().at(-1)?.model;
        if (model !== getAIConfig().models.gemini.standard) return `answered by ${model}`;
      }, checkClass: 'model_selection_failure' }
  ], { models: 'both', replies: ['Sure.'], classify: () => classification({ intent: 'general_question', complexity: 'moderate' }) }),
  negative('follow_up', '"Do I have any reminders for Saturday?" with none: an honest "no", and nothing created', [
    { say: 'Do I have any reminders for Saturday?', intent: 'list_reminders', outcome: 'answered', reminders: 0, reply: /\b(?:no|don't have|nothing|aren't any|not have)\b/i }
  ])
];

export const UNDERSTANDING_SCENARIOS: Scenario[] = [...ambiguous, ...multiMessage, ...corrections, ...followUp];
