import { dbService } from '../server/db.js';
import type { AgentResult } from '../orchestration/types.js';
import type { Event } from '../types/index.js';
import { isClockTime } from '../utils/timezone.js';
import { formatOffsetLabel, joinList } from './language.js';
import {
  AgentInput, Candidate, L, clarification, failure, legacyResult, optionList, resolveTarget, toOptions, vary, when
} from './shared.js';
import { settleAmbiguousHour } from './ReminderAgent.js';
import { isPlausibleTitle } from './intentHeuristics.js';

/**
 * Event Agent — events are things the student will ATTEND or follow. They live in their own
 * collection, with their own operations and their own advance notifications. This agent
 * never creates a reminder on behalf of an event.
 */

const AGENT = 'event' as const;

function eventTime(event: { time?: string }): string | undefined {
  return event.time && isClockTime(event.time) ? event.time : undefined;
}

function candidates(input: AgentInput): Candidate[] {
  return dbService.getEvents(input.userId)
    .filter(e => typeof e.date === 'string' && e.date >= input.ctx.now.date)
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))
    .map(e => ({ id: e.id, title: e.title, date: e.date, time: eventTime(e), label: `${e.title} — ${when(e.date, eventTime(e), input)}` }));
}

function advanceLine(input: AgentInput, offsets: number[]): string {
  const distinct = [...new Set(offsets)].sort((a, b) => b - a);
  if (distinct.length === 0) return '';
  const labels = distinct.map(o => o === 0 ? L(input.lang, 'on the day', 'le jour même') : formatOffsetLabel(o, input.lang));
  return ' ' + L(input.lang, `I'll notify you ${joinList(labels, 'en')}.`, `Je te préviendrai ${joinList(labels, 'fr')}.`);
}

async function create(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  let entities = settleAmbiguousHour(input.action.entities, input.text);
  const missing: string[] = [];
  // "my event", "Friday" or "it" is not a name: ask for one rather than save a placeholder.
  if (!isPlausibleTitle(entities.title)) {
    entities = { ...entities, title: undefined };
    missing.push('title');
  }
  if (!entities.date) missing.push('date');

  // "February 30th" is not a day: say so, rather than ask for the date as if none was given.
  if (!entities.date && entities.unresolvedDate && isPlausibleTitle(entities.title)) {
    const written = entities.unresolvedDate;
    return clarification(AGENT, input, {
      entities: { ...entities, unresolvedDate: undefined }, missing: ['date'],
      question: L(lang, `"${written}" isn't a date on the calendar. What date is "${entities.title}" on?`,
        `« ${written} » n'existe pas dans le calendrier. À quelle date a lieu « ${entities.title} » ?`)
    });
  }

  if (missing.length > 0) {
    const question = missing.length === 2
      ? L(lang, 'What is the event called, and what date is it on?', 'Comment s\'appelle l\'événement, et à quelle date a-t-il lieu ?')
      : missing[0] === 'title'
        ? L(lang, `What is the event${entities.date ? ` ${when(entities.date, entities.time, input)}` : ''} called?`,
            `Comment s'appelle l'événement${entities.date ? ` ${when(entities.date, entities.time, input)}` : ''} ?`)
        : L(lang, `What date is "${entities.title}" on?`, `À quelle date a lieu « ${entities.title} » ?`);
    return clarification(AGENT, input, {
      entities, missing, question,
      legacy: legacyResult('EVENT', 'Event', 'CREATE', true, question, { pending: true, missingFields: missing })
    });
  }

  if (entities.date! < input.ctx.now.date) {
    return clarification(AGENT, input, {
      entities: { ...entities, date: undefined },
      missing: ['date'],
      question: L(lang, `${when(entities.date!, undefined, input)} has already passed. What date is "${entities.title}" on?`,
        `${when(entities.date!, undefined, input)} est déjà passé. À quelle date a lieu « ${entities.title} » ?`)
    });
  }

  const result = await input.tools.execute('create_event', {
    title: entities.title,
    date: entities.date,
    ...(entities.time ? { time: entities.time } : {}),
    ...(entities.location ? { location: entities.location } : {}),
    ...(entities.description ? { description: entities.description } : {}),
    ...(entities.notificationOffsetsMinutes?.length ? { advance_notification_offsets_minutes: [...entities.notificationOffsetsMinutes, 0] } : {})
  }, input.toolCtx);

  if (!result.ok) {
    const summary = L(lang, `I couldn't register that event (${result.error?.message}).`, `Je n'ai pas pu enregistrer cet événement (${result.error?.message}).`);
    return failure(AGENT, 'create_event', summary, [result], legacyResult('EVENT', 'Event', 'CREATE', false, summary, undefined, result.error?.message));
  }

  const event: Event = result.data.event;
  const offsets: number[] = (result.data.notifications || []).map((n: any) => n.offset_minutes);
  const where = event.location && event.location !== 'Not specified' ? L(lang, ` at ${event.location}`, ` à ${event.location}`) : '';
  let summary: string;
  if (result.duplicate) {
    summary = L(lang,
      `"${event.title}" is already in your events for ${when(event.date, eventTime(event), input)}. I didn't add it twice.`,
      `« ${event.title} » est déjà dans tes événements pour ${when(event.date, eventTime(event), input)}. Je ne l'ai pas ajouté une deuxième fois.`);
  } else {
    const at = when(event.date, eventTime(event), input);
    summary = L(lang,
      vary(input, [
        `Registered — "${event.title}" ${at}${where}.`,
        `"${event.title}" is in your events, ${at}${where}.`,
        `Done — I've added "${event.title}" ${at}${where}.`
      ]),
      vary(input, [
        `C'est enregistré — « ${event.title} » ${at}${where}.`,
        `« ${event.title} » est dans tes événements, ${at}${where}.`,
        `C'est fait — j'ai ajouté « ${event.title} » ${at}${where}.`
      ]));
    summary += advanceLine(input, offsets);
  }

  return {
    agent: AGENT, intent: 'create_event', outcome: 'completed', toolResults: [result], summary,
    facts: { event: { title: event.title, date: event.date, time: eventTime(event) || null, location: where ? event.location : null }, notification_offsets_minutes: offsets, already_existed: Boolean(result.duplicate) },
    legacy: legacyResult('EVENT', 'Event', 'CREATE', true, summary, event)
  };
}

async function locate(input: AgentInput, verb: { en: string; fr: string }): Promise<{ target?: Candidate; via?: string; result?: AgentResult }> {
  const { lang } = input;
  const all = candidates(input);
  const resolution = resolveTarget({
    candidates: all,
    entities: input.action.entities,
    text: input.text,
    lastRefId: input.ctx.state.last_refs.event?.id,
    pending: input.pending
  });
  if (resolution.status === 'found') return { target: resolution.candidate, via: resolution.via };
  if (resolution.status === 'ambiguous') {
    const question = L(lang, `Which event should I ${verb.en}?`, `Quel événement dois-je ${verb.fr} ?`) + '\n' + optionList(resolution.options);
    return { result: clarification(AGENT, input, { missing: ['target'], question, options: toOptions(resolution.options) }) };
  }
  const named = input.action.entities.targetTitle;
  const summary = all.length === 0
    ? L(lang, 'You have no upcoming events saved.', 'Tu n\'as aucun événement à venir enregistré.')
    : named
      ? L(lang, `I couldn't find an upcoming event matching "${named}".`, `Je n'ai trouvé aucun événement à venir correspondant à « ${named} ».`)
      : L(lang, 'I couldn\'t find the event you mean.', 'Je n\'ai pas trouvé l\'événement dont tu parles.');
  return {
    result: {
      agent: AGENT, intent: input.action.intent, outcome: 'not_found', toolResults: [], summary,
      legacy: legacyResult('EVENT', 'Event', input.action.intent === 'delete_event' ? 'DELETE' : 'UPDATE', false, summary, undefined, 'not_found')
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
  if (entities.location) changes.location = entities.location;
  if (entities.notificationOffsetsMinutes?.length) changes.advance_notification_offsets_minutes = [...entities.notificationOffsetsMinutes, 0];

  if (Object.keys(changes).length === 0) {
    return clarification(AGENT, input, {
      entities, missing: ['change'], targetId: target.id,
      question: L(lang, `What would you like to change about "${target.title}"?`, `Que veux-tu modifier pour « ${target.title} » ?`)
    });
  }

  const result = await input.tools.execute('update_event', { id: target.id, ...changes }, input.toolCtx);
  if (!result.ok) {
    const summary = L(lang, `I couldn't update "${target.title}" (${result.error?.message}).`, `Je n'ai pas pu modifier « ${target.title} » (${result.error?.message}).`);
    return failure(AGENT, 'update_event', summary, [result], legacyResult('EVENT', 'Event', 'UPDATE', false, summary, undefined, result.error?.message));
  }

  const event: Event = result.data.event;
  const previous = result.data.previous as { title: string; date: string; time: string };
  const moved = previous.date !== event.date || previous.time !== event.time;
  let summary = moved
    ? L(lang,
        `Updated — "${event.title}" is now ${when(event.date, eventTime(event), input)} (it was ${when(previous.date, isClockTime(previous.time) ? previous.time : undefined, input)}).`,
        `C'est modifié — « ${event.title} » est maintenant ${when(event.date, eventTime(event), input)} (au lieu de ${when(previous.date, isClockTime(previous.time) ? previous.time : undefined, input)}).`)
    : L(lang, `Updated "${event.title}".`, `« ${event.title} » a été mis à jour.`);
  if (moved || changes.advance_notification_offsets_minutes) {
    summary += advanceLine(input, (result.data.notifications || []).map((n: any) => n.offset_minutes));
  }

  return {
    agent: AGENT, intent: 'update_event', outcome: 'completed', toolResults: [result], summary,
    facts: { event: { title: event.title, date: event.date, time: eventTime(event) || null }, previous },
    legacy: legacyResult('EVENT', 'Event', 'UPDATE', true, summary, event)
  };
}

async function remove(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const located = await locate(input, { en: 'delete', fr: 'supprimer' });
  if (!located.target) return located.result!;
  const target = located.target;

  // Same rule as for reminders: an inferred target is named and confirmed before deletion.
  if ((located.via === 'last' || located.via === 'only') && !input.pending) {
    return clarification(AGENT, input, {
      kind: 'confirmation', missing: [], targetId: target.id,
      question: L(lang,
        `Delete the event "${target.title}" (${when(target.date!, target.time, input)})?`,
        `Supprimer l'événement « ${target.title} » (${when(target.date!, target.time, input)}) ?`)
    });
  }

  const result = await input.tools.execute('delete_event', { id: target.id }, input.toolCtx);
  if (!result.ok) {
    const summary = L(lang, `I couldn't delete "${target.title}" (${result.error?.message}).`, `Je n'ai pas pu supprimer « ${target.title} » (${result.error?.message}).`);
    return failure(AGENT, 'delete_event', summary, [result], legacyResult('EVENT', 'Event', 'DELETE', false, summary, undefined, result.error?.message));
  }
  const summary = L(lang,
    `Deleted the event "${target.title}" (${when(target.date!, target.time, input)}).`,
    `L'événement « ${target.title} » (${when(target.date!, target.time, input)}) est supprimé.`);
  return {
    agent: AGENT, intent: 'delete_event', outcome: 'completed', toolResults: [result], summary,
    facts: { deleted: { title: target.title, date: target.date } },
    legacy: legacyResult('EVENT', 'Event', 'DELETE', true, summary, { deletedId: target.id, title: target.title })
  };
}

async function list(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const entities = input.action.entities;
  const result = await input.tools.execute('list_events', {
    ...(entities.date ? { date_from: entities.date, date_to: entities.date } : {}),
    ...(entities.targetTitle || entities.query ? { query: entities.targetTitle || entities.query } : {}),
    limit: 10
  }, input.toolCtx);
  if (!result.ok) {
    return failure(AGENT, 'list_events', L(lang, 'I couldn\'t read your events just now.', 'Je n\'ai pas pu lire tes événements pour le moment.'), [result]);
  }

  const events: Event[] = result.data.events;
  const scope = entities.date ? ` ${when(entities.date, undefined, input)}` : '';
  let summary: string;
  if (events.length === 0) {
    summary = L(lang, `You have no upcoming events${scope}.`, `Tu n'as aucun événement à venir${scope}.`);
  } else {
    const lines = events.map(e => {
      const where = e.location && e.location !== 'Not specified' && e.location !== 'TBD' ? ` (${e.location})` : '';
      return input.channel === 'voice'
        ? `${e.title}, ${when(e.date, eventTime(e), input)}`
        : `- **${e.title}** — ${when(e.date, eventTime(e), input)}${where}`;
    });
    const head = L(lang,
      `You have ${result.data.total} upcoming event${result.data.total > 1 ? 's' : ''}${scope}:`,
      `Tu as ${result.data.total} événement${result.data.total > 1 ? 's' : ''} à venir${scope} :`);
    summary = input.channel === 'voice' ? `${head} ${lines.join('; ')}.` : `${head}\n${lines.join('\n')}`;
  }
  return {
    agent: AGENT, intent: 'list_events', outcome: 'answered', toolResults: [result], summary,
    facts: { total: result.data.total, events: events.map(e => ({ title: e.title, date: e.date, time: eventTime(e) || null })) },
    legacy: legacyResult('VIEW_UPCOMING_EVENTS', 'Event', 'READ', true, summary, events)
  };
}

export const eventAgent = {
  name: AGENT,
  async handle(input: AgentInput): Promise<AgentResult> {
    switch (input.action.intent) {
      case 'create_event': return create(input);
      case 'update_event': return update(input);
      case 'delete_event': return remove(input);
      case 'list_events': return list(input);
      default:
        return failure(AGENT, input.action.intent, 'Unsupported event operation.');
    }
  }
};
