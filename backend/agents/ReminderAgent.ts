import { dbService } from '../server/db.js';
import type { AgentResult, IntentEntities } from '../orchestration/types.js';
import type { Reminder } from '../types/index.js';
import { isActiveReminder } from '../tools/reminderTools.js';
import { addDays, zonedDateTimeToUtc } from '../utils/timezone.js';
import { formatOffsetLabel, formatTimeLabel, joinList } from './language.js';
import { isPlausibleTitle } from './intentHeuristics.js';
import {
  AgentInput, Candidate, L, clarification, failure, legacyResult, optionList, resolveTarget, toOptions, vary, when
} from './shared.js';

/**
 * Reminder Agent — reminders are things the student must DO at a time.
 *
 * Deterministic: it validates what the Intent Agent extracted, asks for whatever is
 * missing, works out which existing reminder an update or deletion refers to, and calls
 * the reminder tools. It reports only what those tools confirm.
 */

const AGENT = 'reminder' as const;

/** Resolves "at 6" once the student says morning/evening, AM/PM. */
export function settleAmbiguousHour(entities: IntentEntities, text: string): IntentEntities {
  if (entities.time || entities.ambiguousHour === undefined) return entities;
  const hour = entities.ambiguousHour;
  let pm = /\b(?:pm|p\.m\.?|afternoon|evening|night|tonight|soir|soir[ée]e|apr[èe]s[- ]midi|nuit)\b/i.test(text);
  let am = /\b(?:am|a\.m\.?|morning|matin|matin[ée]e)\b/i.test(text);
  if (pm === am && entities.dayPart) {
    // Nothing in this message settles it, but the student said "morning"/"evening" earlier.
    am = entities.dayPart === 'morning';
    pm = !am;
  }
  if (pm === am) return entities;
  const resolved = pm ? (hour < 12 ? hour + 12 : hour) : (hour === 12 ? 0 : hour);
  const next = { ...entities, time: `${String(resolved).padStart(2, '0')}:00` };
  delete next.ambiguousHour;
  return next;
}

/**
 * Reminders an update/delete may refer to. Upcoming ones by default; overdue reminders
 * that never fired are included only when the student points at one by name or date, so
 * "move my reminder" is not made ambiguous by leftovers from the past.
 */
function candidates(input: AgentInput): Candidate[] {
  const entities = input.action.entities;
  const includeOverdue = Boolean(entities.targetTitle || entities.targetDate || input.pending?.targetId || input.pending?.options);
  return dbService.getReminders(input.userId)
    .filter(isActiveReminder)
    .filter(r => includeOverdue || (typeof r.date === 'string' && r.date >= input.ctx.now.date))
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))
    .map(r => ({ id: r.id, title: r.title, date: r.date, time: r.time, label: `${r.title} — ${when(r.date, r.time, input)}` }));
}

function notificationLine(input: AgentInput, offsets: number[]): string {
  const distinct = [...new Set(offsets)].sort((a, b) => b - a);
  if (distinct.length <= 1 && (distinct[0] ?? 0) === 0) return '';
  const labels = distinct.map(o => formatOffsetLabel(o, input.lang));
  return ' ' + L(input.lang, `I'll notify you ${joinList(labels, 'en')}.`, `Je te préviendrai ${joinList(labels, 'fr')}.`);
}

async function create(input: AgentInput): Promise<AgentResult> {
  const { lang, ctx } = input;
  let entities = settleAmbiguousHour(input.action.entities, input.text);
  const missing: string[] = [];

  // A title made only of date words or filler ("tomorrow", "it") is not a task.
  if (!isPlausibleTitle(entities.title)) {
    entities = { ...entities, title: undefined };
    missing.push('title');
  }

  if (!entities.time && entities.ambiguousHour !== undefined) {
    const h = entities.ambiguousHour;
    return clarification(AGENT, input, {
      entities,
      missing: [...missing, 'time'],
      question: L(lang, `Do you mean ${h} in the morning or ${h} in the evening?`, `Tu veux dire ${h}h du matin ou ${h}h du soir ?`),
      legacy: legacyResult('REMINDER', 'Reminder', 'CREATE', true, '', { pending: true, missingFields: ['time'] })
    });
  }
  if (!entities.time) missing.push('time');

  // "February 30th" is not a day. Ask which one is meant; never fall back to today.
  if (!entities.date && entities.unresolvedDate) {
    const written = entities.unresolvedDate;
    return clarification(AGENT, input, {
      entities: { ...entities, unresolvedDate: undefined },
      missing: [...missing.filter(m => m !== 'date'), 'date'],
      question: L(lang, `"${written}" isn't a date on the calendar. Which day do you mean?`, `« ${written} » n'existe pas dans le calendrier. Quel jour veux-tu dire ?`),
      legacy: legacyResult('REMINDER', 'Reminder', 'CREATE', true, '', { pending: true, missingFields: ['date'] })
    });
  }

  if (!entities.date && entities.time) {
    if (entities.time > ctx.now.time) {
      entities = { ...entities, date: ctx.now.date };
    } else if (entities.repeat === 'daily') {
      // "Every day at 7 AM", said after 7: the first one is simply tomorrow's. Nothing to ask.
      entities = { ...entities, date: addDays(ctx.now.date, 1) };
    } else if (!missing.includes('title')) {
      // The time has already gone by today: propose tomorrow instead of assuming it.
      const tomorrow = addDays(ctx.now.date, 1);
      return clarification(AGENT, input, {
        kind: 'confirmation',
        entities: { ...entities, date: tomorrow },
        missing: [],
        question: L(lang,
          `It's already past ${formatTimeLabel(entities.time, lang)} today. Should I set it for tomorrow at ${formatTimeLabel(entities.time, lang)}?`,
          `Il est déjà plus de ${formatTimeLabel(entities.time, lang)} aujourd'hui. Je le mets pour demain à ${formatTimeLabel(entities.time, lang)} ?`)
      });
    } else {
      missing.push('date');
    }
  } else if (!entities.date) {
    missing.push('date');
  }

  if (missing.length > 0) {
    // One focused question at a time — what, then when, then the exact time — while
    // everything already said stays in the pending request.
    const what = entities.title ? `"${entities.title}"` : '';
    const dayPartLabel: Record<string, [string, string]> = {
      morning: ['in the morning', 'le matin'],
      afternoon: ['in the afternoon', 'l\'après-midi'],
      evening: ['in the evening', 'le soir'],
      night: ['at night', 'le soir']
    };
    let question: string;
    if (missing.includes('title')) {
      question = L(lang, 'What should I remind you about?', 'Que dois-je te rappeler ?');
    } else if (missing.includes('date') && missing.includes('time')) {
      question = L(lang, `When should I remind you about ${what}?`, `Quand dois-je te rappeler ${what} ?`);
    } else if (missing.includes('time')) {
      const day = entities.date ? ` ${when(entities.date, undefined, input)}` : '';
      const part = entities.dayPart ? dayPartLabel[entities.dayPart] : null;
      question = part
        ? L(lang, `What time ${part[0]}${day}?`, `À quelle heure ${part[1]}${day} ?`)
        : L(lang, `What time should I remind you${day}?`, `À quelle heure dois-je te le rappeler${day} ?`);
    } else {
      question = L(lang, `Which day should I set the reminder ${what} for?`, `Pour quel jour dois-je mettre le rappel ${what} ?`);
    }
    return clarification(AGENT, input, {
      entities,
      missing,
      question,
      legacy: legacyResult('REMINDER', 'Reminder', 'CREATE', true, question, { pending: true, missingFields: missing })
    });
  }

  const instant = zonedDateTimeToUtc(entities.date!, entities.time!, ctx.timezone);
  if (!instant || instant.getTime() < ctx.now.instant.getTime() - 60000) {
    const question = L(lang,
      `${when(entities.date!, entities.time, input)} has already passed. When should I remind you to ${entities.title}?`,
      `${when(entities.date!, entities.time, input)} est déjà passé. Quand dois-je te rappeler : « ${entities.title} » ?`);
    return clarification(AGENT, input, {
      entities: { ...entities, date: undefined, time: undefined },
      missing: ['date', 'time'],
      question
    });
  }

  const result = await input.tools.execute('create_reminder', {
    title: entities.title,
    date: entities.date,
    time: entities.time,
    ...(entities.description ? { description: entities.description } : {}),
    ...(entities.repeat ? { repeat: entities.repeat } : {}),
    ...(entities.priority ? { priority: entities.priority } : {}),
    ...(entities.category ? { category: entities.category } : {}),
    ...(entities.notificationOffsetsMinutes?.length ? { notification_offsets_minutes: [...entities.notificationOffsetsMinutes, 0] } : {})
  }, input.toolCtx);

  if (!result.ok) {
    const summary = L(lang, `I couldn't save that reminder (${result.error?.message}).`, `Je n'ai pas pu enregistrer ce rappel (${result.error?.message}).`);
    return failure(AGENT, 'create_reminder', summary, [result], legacyResult('REMINDER', 'Reminder', 'CREATE', false, summary, undefined, result.error?.message));
  }

  const reminder: Reminder = result.data.reminder;
  const offsets: number[] = (result.data.notifications || []).map((n: any) => n.offset_minutes);
  let summary: string;
  if (result.duplicate) {
    summary = L(lang,
      `You already have that reminder: "${reminder.title}" ${when(reminder.date, reminder.time, input)}. I didn't create a second one.`,
      `Tu as déjà ce rappel : « ${reminder.title} » ${when(reminder.date, reminder.time, input)}. Je n'en ai pas créé un deuxième.`);
  } else {
    const at = when(reminder.date, reminder.time, input);
    summary = L(lang,
      vary(input, [
        `Done — I'll remind you to ${reminder.title} ${at}.`,
        `Got it. I'll remind you to ${reminder.title} ${at}.`,
        `All set — reminder to ${reminder.title}, ${at}.`
      ]),
      vary(input, [
        `C'est noté — je te rappellerai : « ${reminder.title} » ${at}.`,
        `D'accord, je te rappellerai « ${reminder.title} » ${at}.`,
        `C'est fait : je te rappellerai « ${reminder.title} » ${at}.`
      ]));
    summary += notificationLine(input, offsets);
    if (reminder.repeat && reminder.repeat !== 'none') {
      const every = { daily: L(lang, 'every day', 'tous les jours'), weekly: L(lang, 'every week', 'toutes les semaines'), monthly: L(lang, 'every month', 'tous les mois') }[reminder.repeat];
      summary += ' ' + L(lang, `It repeats ${every}.`, `Il se répète ${every}.`);
    }
    const conflicts: Array<{ title: string }> = result.data.conflicts || [];
    if (conflicts.length) {
      summary += ' ' + L(lang, `Heads-up: you also have "${conflicts[0].title}" at that time.`, `À noter : tu as aussi « ${conflicts[0].title} » à cette heure-là.`);
    }
  }

  return {
    agent: AGENT,
    intent: 'create_reminder',
    outcome: 'completed',
    toolResults: [result],
    summary,
    facts: { reminder: { title: reminder.title, date: reminder.date, time: reminder.time, repeat: reminder.repeat }, notification_offsets_minutes: offsets, already_existed: Boolean(result.duplicate) },
    legacy: legacyResult('REMINDER', 'Reminder', 'CREATE', true, summary, { ...reminder, followUpText: summary, missingFields: [] })
  };
}

async function locate(input: AgentInput, verb: { en: string; fr: string }): Promise<{ target?: Candidate; via?: string; result?: AgentResult }> {
  const { lang } = input;
  const all = candidates(input);
  const resolution = resolveTarget({
    candidates: all,
    entities: input.action.entities,
    text: input.text,
    lastRefId: input.ctx.state.last_refs.reminder?.id,
    pending: input.pending
  });

  if (resolution.status === 'found') return { target: resolution.candidate, via: resolution.via };

  if (resolution.status === 'ambiguous') {
    const question = L(lang, `Which reminder should I ${verb.en}?`, `Quel rappel dois-je ${verb.fr} ?`) + '\n' + optionList(resolution.options);
    return {
      result: clarification(AGENT, input, { missing: ['target'], question, options: toOptions(resolution.options) })
    };
  }

  const named = input.action.entities.targetTitle;
  const summary = all.length === 0
    ? L(lang, 'You have no active reminders at the moment.', 'Tu n\'as aucun rappel actif pour le moment.')
    : named
      ? L(lang, `I couldn't find an active reminder matching "${named}".`, `Je n'ai trouvé aucun rappel actif correspondant à « ${named} ».`)
      : L(lang, 'I couldn\'t find the reminder you mean.', 'Je n\'ai pas trouvé le rappel dont tu parles.');
  return {
    result: {
      agent: AGENT, intent: input.action.intent, outcome: 'not_found', toolResults: [], summary,
      legacy: legacyResult('REMINDER', 'Reminder', input.action.intent === 'delete_reminder' ? 'DELETE' : 'UPDATE', false, summary, undefined, 'not_found')
    }
  };
}

async function update(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const located = await locate(input, { en: 'change', fr: 'modifier' });
  if (!located.target) return located.result!;
  const target = located.target;
  const entities = settleAmbiguousHour(input.action.entities, input.text);

  if (!entities.time && entities.ambiguousHour !== undefined) {
    const h = entities.ambiguousHour;
    return clarification(AGENT, input, {
      entities, missing: ['time'], targetId: target.id,
      question: L(lang, `Do you mean ${h} in the morning or ${h} in the evening?`, `Tu veux dire ${h}h du matin ou ${h}h du soir ?`)
    });
  }

  const changes: Record<string, unknown> = {};
  if (entities.date && entities.date !== target.date) changes.date = entities.date;
  if (entities.time && entities.time !== target.time) changes.time = entities.time;
  if (entities.newTitle) changes.title = entities.newTitle;
  if (entities.repeat) changes.repeat = entities.repeat;
  if (entities.priority) changes.priority = entities.priority;
  if (entities.notificationOffsetsMinutes?.length) changes.notification_offsets_minutes = [...entities.notificationOffsetsMinutes, 0];

  if (Object.keys(changes).length === 0) {
    return clarification(AGENT, input, {
      entities, missing: ['change'], targetId: target.id,
      question: L(lang, `What would you like to change about "${target.title}" (${when(target.date!, target.time, input)})?`,
        `Que veux-tu modifier pour « ${target.title} » (${when(target.date!, target.time, input)}) ?`)
    });
  }

  const result = await input.tools.execute('update_reminder', { id: target.id, ...changes }, input.toolCtx);
  if (!result.ok) {
    const summary = L(lang, `I couldn't update "${target.title}" (${result.error?.message}).`, `Je n'ai pas pu modifier « ${target.title} » (${result.error?.message}).`);
    return failure(AGENT, 'update_reminder', summary, [result], legacyResult('REMINDER', 'Reminder', 'UPDATE', false, summary, undefined, result.error?.message));
  }

  const reminder: Reminder = result.data.reminder;
  const previous = result.data.previous as { title: string; date: string; time: string };
  const moved = previous.date !== reminder.date || previous.time !== reminder.time;
  let summary = moved
    ? L(lang,
        `Updated — "${reminder.title}" is now ${when(reminder.date, reminder.time, input)} (it was ${when(previous.date, previous.time, input)}).`,
        `C'est modifié — « ${reminder.title} » est maintenant ${when(reminder.date, reminder.time, input)} (au lieu de ${when(previous.date, previous.time, input)}).`)
    : L(lang, `Updated "${reminder.title}".`, `« ${reminder.title} » a été mis à jour.`);
  if (changes.notification_offsets_minutes) {
    summary += notificationLine(input, (result.data.notifications || []).map((n: any) => n.offset_minutes));
  }

  return {
    agent: AGENT, intent: 'update_reminder', outcome: 'completed', toolResults: [result], summary,
    facts: { reminder: { title: reminder.title, date: reminder.date, time: reminder.time }, previous },
    legacy: legacyResult('REMINDER', 'Reminder', 'UPDATE', true, summary, reminder)
  };
}

async function remove(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const located = await locate(input, { en: 'delete', fr: 'supprimer' });
  if (!located.target) return located.result!;
  const target = located.target;

  // Deleting cannot be undone. When the student did not name the reminder and Xena worked
  // out which one they mean, it says which one and waits for a yes.
  if ((located.via === 'last' || located.via === 'only') && !input.pending) {
    return clarification(AGENT, input, {
      kind: 'confirmation', missing: [], targetId: target.id,
      question: L(lang,
        `Delete the reminder "${target.title}" (${when(target.date!, target.time, input)})?`,
        `Supprimer le rappel « ${target.title} » (${when(target.date!, target.time, input)}) ?`)
    });
  }

  const result = await input.tools.execute('delete_reminder', { id: target.id }, input.toolCtx);
  if (!result.ok) {
    const summary = L(lang, `I couldn't delete "${target.title}" (${result.error?.message}).`, `Je n'ai pas pu supprimer « ${target.title} » (${result.error?.message}).`);
    return failure(AGENT, 'delete_reminder', summary, [result], legacyResult('REMINDER', 'Reminder', 'DELETE', false, summary, undefined, result.error?.message));
  }
  const summary = L(lang,
    `Deleted the reminder "${target.title}" (${when(target.date!, target.time, input)}).`,
    `Le rappel « ${target.title} » (${when(target.date!, target.time, input)}) est supprimé.`);
  return {
    agent: AGENT, intent: 'delete_reminder', outcome: 'completed', toolResults: [result], summary,
    facts: { deleted: { title: target.title, date: target.date, time: target.time } },
    legacy: legacyResult('REMINDER', 'Reminder', 'DELETE', true, summary, { deletedId: target.id, title: target.title })
  };
}

async function list(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const entities = input.action.entities;
  const result = await input.tools.execute('list_reminders', {
    ...(entities.date ? { date_from: entities.date, date_to: entities.date } : {}),
    ...(entities.targetTitle || entities.query ? { query: entities.targetTitle || entities.query } : {}),
    limit: 10
  }, input.toolCtx);
  if (!result.ok) {
    return failure(AGENT, 'list_reminders', L(lang, 'I couldn\'t read your reminders just now.', 'Je n\'ai pas pu lire tes rappels pour le moment.'), [result]);
  }

  const reminders: Reminder[] = result.data.reminders;
  const scope = entities.date ? ` ${when(entities.date, undefined, input)}` : '';
  let summary: string;
  if (reminders.length === 0) {
    summary = L(lang, `You have no upcoming reminders${scope}.`, `Tu n'as aucun rappel à venir${scope}.`);
  } else {
    const lines = reminders.map(r => input.channel === 'voice'
      ? `${r.title}, ${when(r.date, r.time, input)}`
      : `- **${r.title}** — ${when(r.date, r.time, input)}`);
    const head = L(lang,
      `You have ${result.data.total} upcoming reminder${result.data.total > 1 ? 's' : ''}${scope}:`,
      `Tu as ${result.data.total} rappel${result.data.total > 1 ? 's' : ''} à venir${scope} :`);
    summary = input.channel === 'voice' ? `${head} ${lines.join('; ')}.` : `${head}\n${lines.join('\n')}`;
  }
  return {
    agent: AGENT, intent: 'list_reminders', outcome: 'answered', toolResults: [result], summary,
    facts: { total: result.data.total, reminders: reminders.map(r => ({ title: r.title, date: r.date, time: r.time })) },
    legacy: legacyResult('REMINDER', 'Reminder', 'READ', true, summary, reminders)
  };
}

export const reminderAgent = {
  name: AGENT,
  async handle(input: AgentInput): Promise<AgentResult> {
    switch (input.action.intent) {
      case 'create_reminder': return create(input);
      case 'update_reminder': return update(input);
      case 'delete_reminder': return remove(input);
      case 'list_reminders': return list(input);
      default:
        return failure(AGENT, input.action.intent, 'Unsupported reminder operation.');
    }
  }
};
