import '../../tests/setup.js';
import { classification } from '../../tests/helpers.js';
import { topicTracker } from '../../memory/TopicTracker.js';
import { getAIConfig } from '../../providers/modelConfig.js';
import { D, Scenario, TurnSpec, byMessage, lastMessages, lastSystem, negative, scenario } from '../dsl.js';

/**
 * Categories 1-5: greetings, natural conversation, long conversations, topic switching
 * and topic resumption.
 */

const chat = ['conversation', 'general_question'] as const;
const noMarkdown = /[*#`]|^\s*[-\d]+[.)]\s/m;

// ---- 1. Simple greetings ---------------------------------------------------------------

const greetings: Scenario[] = [
  scenario('greetings', '"Hello!" opens a conversation and touches nothing', [
    { say: 'Hello!', intent: [...chat], outcome: 'none', unchanged: true, reply: /\S/, pending: null }
  ]),
  scenario('greetings', 'A French greeting is answered in French', [
    { say: 'Bonjour Xena !', intent: [...chat], outcome: 'none', unchanged: true, reply: /\S/,
      check: w => w.state().language === 'fr' ? undefined : `conversation language is ${w.state().language}`, checkClass: 'response_generation_failure' }
  ]),
  scenario('greetings', '"Good morning, how are you today?" is small talk', [
    { say: 'Good morning, how are you today?', intent: [...chat], outcome: 'none', unchanged: true, reply: /\S/ }
  ]),
  scenario('greetings', 'A greeting costs one fast-model call: no classifier, no advanced model', [
    { say: 'Hey', outcome: 'none', unchanged: true, reply: /^Hey! What are we working on today\?$/,
      check: w => {
        if (w.classifierCalls().length !== 0) return 'the intent classifier was called for a greeting';
        if (w.h.anthropic.calls.length !== 0) return 'the advanced model was called for a greeting';
        const call = w.conversationCalls().at(-1);
        if (!call) return 'no conversation model call';
        if (call.model !== getAIConfig().models.gemini.fast) return `answered by ${call.model}, expected the fast model`;
      }, checkClass: 'model_selection_failure' }
  ], { models: 'both', replies: ['Hey! What are we working on today?'] }),
  scenario('greetings', '"Thanks a lot!" after an action does not repeat or undo it', [
    { say: 'Remind me to call the registrar tomorrow at 10 AM.', outcome: 'completed', reminders: 1 },
    { say: 'Thanks a lot!', intent: [...chat], outcome: 'none', unchanged: true, reminders: 1 }
  ]),
  scenario('greetings', '"Who are you?" is answered from Xena\'s identity without any model call', [
    { say: 'Who are you?', intent: 'general_question', outcome: 'none', unchanged: true, reply: /Xena/,
      check: w => w.turnCalls.length === 0 ? undefined : `${w.turnCalls.length} model call(s) for an identity question`, checkClass: 'model_selection_failure' }
  ], { models: 'both' }),
  negative('greetings', '"Good night!" stays a greeting even if a model would call it a reminder', [
    { say: 'Good night!', outcome: 'none', reminders: 0 }
  ], {
    models: 'both', replies: ['Good night! Sleep well.'],
    classify: () => classification({ intent: 'create_reminder', explicit_action_requested: true, confidence: 1, entities: { title: 'Sleep', date: D.tomorrow, time: '22:00' } })
  }),
  scenario('greetings', 'A casual French greeting gets the scripted French reply', [
    { say: 'Salut, ça va ?', outcome: 'none', unchanged: true, reply: /^Ça va bien ! Et toi \?$/,
      check: w => w.state().language === 'fr' ? undefined : `conversation language is ${w.state().language}`, checkClass: 'response_generation_failure' }
  ], { models: 'both', replies: ['Ça va bien ! Et toi ?'] }),
  scenario('greetings', 'A spoken greeting is answered in the spoken style', [
    { say: 'hello xena', voice: true, outcome: 'none', unchanged: true, reply: /\S/, replyNot: noMarkdown,
      check: w => /You are being spoken aloud/.test(lastSystem(w)) ? undefined : 'the model was not told the reply is spoken', checkClass: 'response_generation_failure' }
  ], { models: 'both', replies: ['Hi there. How can I help?'] })
];

// ---- 2. Natural conversations ----------------------------------------------------------

const natural: Scenario[] = [
  negative('natural', '"I have to study tomorrow." must not create a reminder', [
    { say: 'I have to study tomorrow.', reminders: 0, replyNot: /\b(?:reminder (?:is )?set|I(?:'ve| have) (?:set|created|added))\b/i }
  ]),
  negative('natural', '"I might have an event next week." must not create an event', [
    { say: 'I might have an event next week.', events: 0, replyNot: /\b(?:registered|I(?:'ve| have) (?:added|created|saved))\b/i }
  ]),
  negative('natural', 'Mentioning, thinking aloud and intending are never commands', [
    'I need to study at 6 PM.',
    'I will probably study at 6 PM.',
    'I should remember to study tomorrow.',
    'My friend told me to set reminders more often.',
    'Reminders are useful I guess.',
    'Tomorrow at 9 I have class.',
    { say: 'I should probably call my father tomorrow.', reminders: 0, events: 0, vault: 0, plans: 0 }
  ]),
  negative('natural', 'A model that is 100% sure is still not allowed to act on a statement', [
    { say: 'I have to study for my exam tomorrow.', gate: 'blocked_not_explicit', outcome: 'offered', reminders: 0,
      check: w => w.classifierCalls().length === 1 ? undefined : 'the classifier was not consulted (the test would prove nothing)' },
    { say: 'No thanks', reminders: 0, pending: null, reply: /left everything as it is/i }
  ], {
    models: 'both',
    classify: byMessage([[/study for my exam/i, classification({
      intent: 'create_reminder', explicit_action_requested: true, confidence: 1,
      entities: { title: 'Study', date: D.tomorrow, date_expression: 'tomorrow' }
    })]], classification())
  }),
  negative('natural', 'A four-message chat about exam stress stays a chat', [
    { say: 'I am really worried about my mathematics examination.', outcome: 'none', reply: /^What part worries you most\?$/,
      check: w => /under pressure or worried/.test(lastSystem(w)) ? undefined : 'no tone hint reached the model', checkClass: 'response_generation_failure' },
    { say: 'Mostly integrals, I keep making sign errors.', outcome: 'none', reply: /^Sign errors usually come from rushing/ },
    { say: 'Yeah, I do rush when the clock is running.', outcome: 'none' },
    { say: 'I will try that this evening at 8.', outcome: 'none', reminders: 0, plans: 0 }
  ], {
    models: 'both',
    replies: [
      'What part worries you most?',
      'Sign errors usually come from rushing. Do you check each step, or only the final answer?',
      'Then slow the first two lines down and the rest follows.',
      'Good plan. Tell me how it goes.'
    ]
  }),
  negative('natural', 'Musing about planning is not a request for a plan', [
    'I was thinking about organising my week at some point.',
    { say: 'Maybe I should plan my Saturday better.', plans: 0 },
    { say: 'My days have been badly organised lately.', plans: 0 }
  ]),
  negative('natural', '"I really need to remember that…" is offered for the Vault, and declined', [
    { say: 'I really need to remember that my locker code changed.', outcome: 'offered', vault: 0, reply: /Vault/i },
    { say: 'No thanks', vault: 0, pending: null }
  ]),
  negative('natural', 'A model reply that claims an action Xena never performed is not sent', [
    { say: 'Tomorrow at 9 I have class.', outcome: 'none', reminders: 0,
      reply: [/^Sounds like a full morning\./, /I haven't saved or changed anything yet/],
      replyNot: /I(?:'ve| have) set a reminder/i }
  ], { models: 'both', replies: ['Sounds like a full morning. I\'ve set a reminder for your class tomorrow at 9.'] }),
  negative('natural', 'The same false claim, already streamed, is corrected in the same reply', [
    { say: 'Tomorrow at 9 I have class.', outcome: 'none', reminders: 0, extra: { onChunk: () => {} },
      reply: /To be clear: I haven't saved or changed anything yet/ }
  ], { models: 'both', replies: ['I\'ve set a reminder for your class tomorrow at 9.'] }),
  negative('natural', 'A false claim in French is caught too ("J\'ai créé un rappel…")', [
    { say: 'Demain à 9h j\'ai cours.', outcome: 'none', reminders: 0,
      reply: /Je n'ai encore rien enregistré ni modifié/, replyNot: /J'ai créé un rappel/i }
  ], { models: 'both', replies: ['J\'ai créé un rappel pour ton cours de demain à 9h.'], classify: () => classification({ language: 'fr' }) }),
  scenario('natural', 'Chat, then a real request, then chat again: exactly one action', [
    { say: 'I am so tired today.', outcome: 'none', unchanged: true },
    { say: 'Remind me to go to bed early tomorrow at 10 PM.', outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '22:00' } },
    { say: 'Thanks, that helps.', outcome: 'none', unchanged: true, reminders: 1 }
  ]),
  negative('natural', 'Talking about the past is not a command', [
    'Yesterday I registered for the hackathon and saved all my notes.',
    'Last week I planned my revision and it went well.',
    { say: 'I deleted a lot of old files this morning.', reminders: 0, events: 0, vault: 0, plans: 0 }
  ]),
  negative('natural', '"Can you create reminders?" asks what Xena can do; it creates none', [
    { say: 'Can you create reminders?', outcome: 'none', reminders: 0, reply: /\S/ }
  ])
];

// ---- 3. Long conversations -------------------------------------------------------------

const filler = (count: number, label = 'I am telling you about my day, part'): TurnSpec[] =>
  Array.from({ length: count }, (_, i) => ({ say: `${label} ${i + 1}.`, unchanged: true }));

const SUBJECTS = ['algebra', 'physics', 'chemistry', 'biology', 'history', 'economics', 'statistics', 'programming', 'geography', 'philosophy', 'accounting', 'networks'];
const sixtyStatements: string[] = SUBJECTS.flatMap((subject, i) => [
  `I have to revise ${subject} tomorrow.`,
  `I will probably work on ${subject} at ${5 + (i % 5)} PM.`,
  `My ${subject} class is on Friday at ${8 + (i % 4)} AM.`,
  `I was thinking I should study ${subject} this weekend.`,
  `The ${subject} exam next week worries me a little.`
]);

/** Ten distinct, valid clock times: 7:30 AM … 11:30 AM, then 1:30 PM … 5:30 PM. */
const clock = (k: number) => k < 5 ? `${7 + k}:30 AM` : `${k - 4}:30 PM`;

const long: Scenario[] = [
  scenario('long', '20 turns: a reminder created early is still the one changed at the end', [
    { say: 'Hello!', unchanged: true },
    { say: 'Remind me to submit my lab report tomorrow at 5 PM.', outcome: 'completed', reminders: 1 },
    ...filler(16),
    { say: 'Move my reminder to 7 PM.', intent: 'update_reminder', outcome: 'completed', reminders: 1, hasReminder: { title: /lab report/i, date: D.tomorrow, time: '19:00' } },
    { say: 'What reminders do I have?', intent: 'list_reminders', outcome: 'answered', unchanged: true, reply: [/lab report/i, /7(?::00)?\s*PM/i] }
  ], { after: w => w.state().turn_count === 20 ? undefined : `turn counter is ${w.state().turn_count}` }),

  scenario('long', '50 turns: something said at the start is handed back when asked about', [
    { say: 'My thesis supervisor is Professor Adeyemi and she wants the draft chapter by March.', unchanged: true },
    ...filler(47, 'Unrelated chat about football, number'),
    { say: 'Who is my thesis supervisor again?', outcome: 'none', unchanged: true,
      check: w => {
        if (!/Professor Adeyemi/.test(lastSystem(w))) return 'the earlier statement did not reach the model';
        if (/Professor Adeyemi/.test(lastMessages(w))) return 'the statement was still in the message window (the test would prove nothing)';
      }, checkClass: 'memory_failure' },
    { say: 'Thanks!', unchanged: true }
  ], { models: 'both', classify: () => classification({ intent: 'general_question' }), replies: ['Okay.'] }),

  scenario('long', '100 turns: ten requests among ninety remarks give exactly ten reminders', [
    ...Array.from({ length: 99 }, (_, i): TurnSpec => (i % 10 === 4)
      ? { say: `Remind me to review chapter ${Math.floor(i / 10) + 1} tomorrow at ${clock(Math.floor(i / 10))}.`, outcome: 'completed', reminders: Math.floor(i / 10) + 1 }
      : { say: `Just thinking out loud about lecture ${i + 1}, nothing to do.`, unchanged: true }),
    { say: 'Delete my chapter 3 reminder.', intent: 'delete_reminder', outcome: 'completed', reminders: 9 }
  ], {
    after: w => {
      const titles = w.reminders().map(r => String(r.title).toLowerCase());
      if (new Set(titles).size !== titles.length) return `duplicate reminders: ${titles.join(', ')}`;
      if (titles.some(t => /chapter 3\b/.test(t))) return 'chapter 3 is still there';
      if (w.state().turn_count !== 100) return `turn counter is ${w.state().turn_count}`;
    }
  }),

  scenario('long', '30 turns with a model: the context sent stays bounded and carries a summary', [
    ...filler(29, 'Here is another thought about my semester, number'),
    { say: 'So what do you think overall?', outcome: 'none', unchanged: true,
      check: w => {
        const call = w.conversationCalls().at(-1);
        if (!call) return 'no conversation call';
        const limit = getAIConfig().memory.shortTermMessages + 1;
        if (call.messages.length > limit) return `${call.messages.length} messages were sent (limit ${limit})`;
        if (!/Earlier, the student talked with Xena about their studies\./.test(call.system)) return 'the rolling summary is missing from the prompt';
      }, checkClass: 'memory_failure' }
  ], { models: 'both', replies: ['Okay.'] }),

  scenario('long', '25 turns in French: the reminder set at the start is listed at the end', [
    { say: 'Rappelle-moi de rendre mon mémoire demain à 16h.', outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '16:00' } },
    ...filler(23, 'Je te raconte ma journée, partie'),
    { say: 'Quels sont mes rappels ?', intent: 'list_reminders', outcome: 'answered', unchanged: true, reply: /m[ée]moire/i }
  ]),

  negative('long', '60 statements about subjects, days and times create nothing at all', sixtyStatements, {
    after: w => (w.reminders().length + w.events().length + w.vault().length + w.plans().length) === 0 ? undefined : 'something was stored'
  }),

  scenario('long', '40 turns over many subjects: topic threads stay capped', [
    ...Array.from({ length: 40 }, (_, i): TurnSpec => ({ say: `By the way, tell me something about ${SUBJECTS[i % SUBJECTS.length]} topic ${i + 1}.`, unchanged: true }))
  ], {
    models: 'both', replies: ['Okay.'],
    classify: message => classification({ intent: 'general_question', topic: message.replace(/^By the way, tell me something about /, '').replace(/\.$/, ''), topic_shift: 'new' }),
    after: w => {
      const topics = w.state().topics || [];
      if (topics.length > 12) return `${topics.length} topic threads are kept`;
      if (topics.length < 2) return 'topic threads were not tracked';
    }
  })
];

// ---- 4. Topic switching ----------------------------------------------------------------

const topicSwitch: Scenario[] = [
  scenario('topic_switch', 'An unfinished reminder is parked when the student asks for an event instead', [
    { say: 'Remind me to study chemistry tomorrow.', outcome: 'needs_clarification', reminders: 0, pending: 'create_reminder' },
    { say: 'Register an event called Tech Talk on Friday at 3 PM.', intent: 'create_event', outcome: 'completed', events: 1, reminders: 0, pending: null,
      check: w => topicTracker.suspended(w.state()).some(t => t.pending?.intent === 'create_reminder') ? undefined : 'the unfinished reminder was dropped instead of parked' }
  ]),
  scenario('topic_switch', 'A digression opens a new thread and keeps the previous one', [
    { say: 'Help me organize my examination preparation, the exam is CSC305 next week.', unchanged: true },
    { say: 'I am not very prepared for the exam, the recursion chapter confuses me.', unchanged: true },
    { say: 'By the way, what is the difference between RAM and ROM?', unchanged: true,
      check: w => {
        const state = w.state();
        if (!/ram/i.test(topicTracker.active(state)?.label || '')) return `active topic is "${topicTracker.active(state)?.label}"`;
        if (!topicTracker.suspended(state).some(t => t.label === 'examination preparation')) return 'the exam thread was not kept';
      } }
  ], {
    models: 'both', replies: ['Okay.'],
    classify: byMessage(
      [[/RAM and ROM/i, classification({ intent: 'general_question', topic: 'RAM vs ROM', topic_shift: 'new' })]],
      classification({ intent: 'conversation', topic: 'examination preparation', salient_entities: ['CSC305'] }))
  }),
  scenario('topic_switch', 'A side question does not cancel the request Xena is waiting on', [
    { say: 'Remind me to study chemistry tomorrow.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'By the way, what is an isotope exactly?', unchanged: true, reminders: 0, pending: 'create_reminder' },
    { say: 'Oh, and make it 6 PM.', outcome: 'completed', reminders: 1, hasReminder: { title: /chemistry/i, date: D.tomorrow, time: '18:00' }, pending: null }
  ]),
  negative('topic_switch', 'An offer lapses once the student moves on: a later "yes" executes nothing', [
    { say: 'I have an event on Friday.', outcome: 'offered', events: 0 },
    { say: 'Anyway, I am quite tired today.', events: 0, pending: null },
    { say: 'yes', events: 0, reminders: 0 }
  ]),
  scenario('topic_switch', 'Switching from a reminder to the Vault saves the note and nothing else', [
    { say: 'Remind me to call the bank.', outcome: 'needs_clarification', reminders: 0 },
    { say: 'Vault: my account number hint is in the red folder.', intent: 'vault_save', outcome: 'completed', vault: 1, reminders: 0, hasVault: { content: /red folder/i } }
  ]),
  negative('topic_switch', 'A question that happens to contain a time is not the answer to "what time?"', [
    { say: 'Remind me to submit my report tomorrow.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'What time does the library usually close, around 6 PM?', reminders: 0, pending: 'create_reminder' }
  ]),
  negative('topic_switch', 'An offer made in conversation is not executed by an unrelated next message', [
    { say: 'My exam is on Monday and I am a bit stressed.', reminders: 0 },
    { say: 'What is the difference between RAM and ROM?', reminders: 0,
      check: w => w.state().open_question ? 'the offer is still open after the student moved on' : undefined },
    { say: 'Yes', reminders: 0, events: 0 }
  ], { models: 'both', classify: () => classification({ intent: 'conversation' }),
       replies: ['Would you like me to set a reminder for that?', 'RAM is working memory; ROM holds permanent instructions.', 'Glad that helps.'] }),
  scenario('topic_switch', 'Three requests in a row on three subjects each land in their own module', [
    { say: 'Remind me to pay my fees tomorrow at 10 AM.', outcome: 'completed', reminders: 1, events: 0, vault: 0 },
    { say: 'Register an event called Career Fair on Saturday at 9 AM.', outcome: 'completed', reminders: 1, events: 1, vault: 0 },
    { say: 'Vault: the career office is in building C, room 12.', outcome: 'completed', reminders: 1, events: 1, vault: 1 }
  ])
];

// ---- 5. Topic resumption ---------------------------------------------------------------

const exam = byMessage(
  [
    [/RAM and ROM|which one is faster/i, classification({ intent: 'general_question', topic: 'RAM vs ROM', topic_shift: 'new' })],
    [/return to|discussing earlier|revenons/i, classification({ intent: 'conversation', topic: 'examination preparation', topic_shift: 'return' })],
    [/Interesting, thanks/i, classification({ intent: 'conversation', topic: 'RAM vs ROM' })]
  ],
  classification({ intent: 'conversation', topic: 'examination preparation', salient_entities: ['CSC305'] }));

const topicResume: Scenario[] = [
  scenario('topic_resume', '"Back to my reminder" brings the parked request back with its question', [
    { say: 'Remind me to study chemistry tomorrow.', outcome: 'needs_clarification' },
    { say: 'Register an event called Tech Talk on Friday at 3 PM.', outcome: 'completed', events: 1, pending: null },
    { say: 'Okay, back to my reminder.', reply: [/back to that/i, /what time/i], pending: 'create_reminder', reminders: 0,
      check: w => /chemistry/i.test(w.state().pending?.entities.title || '') ? undefined : 'what the student already said was lost' },
    { say: '6 PM', outcome: 'completed', reminders: 1, hasReminder: { title: /chemistry/i, date: D.tomorrow, time: '18:00' }, pending: null }
  ]),
  scenario('topic_resume', '"Let\'s return to my examination" hands the model what was said before the digression', [
    { say: 'Help me organize my examination preparation, the exam is CSC305 next week.', unchanged: true },
    { say: 'I am not very prepared for the exam, the recursion chapter confuses me.', unchanged: true },
    { say: 'By the way, what is the difference between RAM and ROM?', unchanged: true },
    { say: 'And which one is faster, the RAM I guess?', unchanged: true },
    { say: 'Interesting, thanks.', unchanged: true },
    { say: 'Okay, let\'s return to my examination.', unchanged: true,
      check: w => {
        const system = lastSystem(w);
        if (!/coming back to an earlier topic: "examination preparation"/.test(system)) return 'the model was not told which topic is resumed';
        if (!/recursion chapter confuses me/.test(system)) return 'the earlier statement was not handed back';
        if (/recursion chapter/.test(lastMessages(w))) return 'the statement was still in the window (the test would prove nothing)';
        if (topicTracker.active(w.state())?.label !== 'examination preparation') return `active topic is "${topicTracker.active(w.state())?.label}"`;
      } }
  ], { models: 'both', replies: ['Okay.'], classify: exam, env: { XENA_CONTEXT_WINDOW_MESSAGES: '4' } }),
  scenario('topic_resume', '"Let\'s return to what we were discussing earlier" recovers the previous topic', [
    { say: 'Help me organize my examination preparation, the exam is CSC305 next week.', unchanged: true },
    { say: 'I am not very prepared for the exam, the recursion chapter confuses me.', unchanged: true },
    { say: 'By the way, what is the difference between RAM and ROM?', unchanged: true },
    { say: 'Let\'s return to what we were discussing earlier.', unchanged: true,
      check: w => {
        if (topicTracker.active(w.state())?.label !== 'examination preparation') return `active topic is "${topicTracker.active(w.state())?.label}"`;
        if (!/coming back to an earlier topic: "examination preparation"/.test(lastSystem(w))) return 'the model was not told which topic is resumed';
      } }
  ], { models: 'both', replies: ['Okay.'], classify: exam }),
  scenario('topic_resume', 'In French: "Revenons à mon rappel" restores the unfinished reminder', [
    { say: 'Rappelle-moi de réviser la chimie demain.', outcome: 'needs_clarification', pending: 'create_reminder' },
    { say: 'Enregistre un événement appelé Gala vendredi à 19h.', outcome: 'completed', events: 1, pending: null },
    { say: 'Revenons à mon rappel.', reply: /on y revient/i, pending: 'create_reminder', reminders: 0 },
    { say: 'À 18h', outcome: 'completed', reminders: 1, hasReminder: { date: D.tomorrow, time: '18:00' } }
  ]),
  scenario('topic_resume', 'A request parked two subjects ago is still recovered', [
    { say: 'Remind me to renew my library card on Monday.', outcome: 'needs_clarification' },
    { say: 'Register an event called Lab Demo on Friday at 2 PM.', outcome: 'completed', events: 1 },
    { say: 'Vault: the lab is in block D, second floor.', outcome: 'completed', vault: 1 },
    { say: 'Let\'s go back to my reminder.', pending: 'create_reminder', reminders: 0, reply: /what time/i },
    { say: 'At 9 AM', outcome: 'completed', reminders: 1, hasReminder: { title: /library card/i, date: D.monday, time: '09:00' } }
  ]),
  negative('topic_resume', 'Going back to a topic that never existed invents nothing', [
    { say: 'Let\'s go back to my chemistry project.', outcome: 'none', pending: null, reply: /\S/ }
  ]),
  scenario('topic_resume', 'Once the resumed request is done, "back to my reminder" does not recreate it', [
    { say: 'Remind me to email my tutor tomorrow.', outcome: 'needs_clarification' },
    { say: 'Register an event called Study Group on Saturday at 4 PM.', outcome: 'completed' },
    { say: 'Back to my reminder.', pending: 'create_reminder' },
    { say: '8 AM', outcome: 'completed', reminders: 1 },
    { say: 'Back to my reminder.', unchanged: true, reminders: 1, pending: null }
  ])
];

export const CONVERSATION_SCENARIOS: Scenario[] = [...greetings, ...natural, ...long, ...topicSwitch, ...topicResume];
