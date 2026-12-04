import { z } from 'zod';
import { dbService } from '../server/db.js';
import { notificationScheduler, normalizeOffsets } from '../services/NotificationScheduler.js';
import type { Event } from '../types/index.js';
import { ToolDefinition, ToolError, ToolContext } from './ToolRegistry.js';
import { clockTimeField, idField, isoDateField, normalizeClock, normalizeText, offsetsField, assertNotInPast } from './shared.js';
import { relevanceScore } from '../memory/relevance.js';
import { isClockTime } from '../utils/timezone.js';

/**
 * Event tools. An event is something the student attends or follows — a separate entity
 * from a reminder, with its own collection, its own operations and its own notifications
 * (advance notices several days ahead plus one on the day). No reminder record is created
 * on behalf of an event.
 */

const NOT_SPECIFIED = 'Not specified';

const EventRecord = z.looseObject({
  id: z.string(),
  title: z.string(),
  date: z.string()
});

const NotificationView = z.object({
  offset_minutes: z.number(),
  fire_at: z.string(),
  status: z.string()
});

function ownedEvent(userId: string, id: string): Event {
  const event = (dbService.getDb().events || []).find(e => e.id === id && e.user_id === userId);
  if (!event) throw new ToolError('not_found', 'Event not found');
  return event;
}

function notificationsFor(ctx: ToolContext, eventId: string) {
  return notificationScheduler
    .listForSource(ctx.userId, 'event', eventId)
    .filter(n => n.status === 'pending' || n.status === 'delivering')
    .map(n => ({ offset_minutes: n.offset_minutes, fire_at: n.fire_at, status: n.status }));
}

function assertEventNotPast(date: string, time: string | undefined, ctx: ToolContext): void {
  if (time && isClockTime(time)) {
    assertNotInPast(date, time, ctx, 'event');
  } else if (date < ctx.now.date) {
    throw new ToolError('invalid_input', `The event date (${date}) has already passed`);
  }
}

const createEvent: ToolDefinition = {
  name: 'create_event',
  description: 'Register an event the student will attend or follow (name, date, optional time and location). Schedules advance notifications and an event-day notification.',
  kind: 'write',
  inputSchema: z.object({
    title: z.string().trim().min(1).max(200),
    date: isoDateField,
    time: clockTimeField.optional(),
    location: z.string().max(200).optional(),
    description: z.string().max(1000).optional(),
    participants: z.array(z.string().max(80)).max(30).optional(),
    advance_notification_offsets_minutes: offsetsField.optional()
  }),
  outputSchema: z.object({ event: EventRecord, notifications: z.array(NotificationView) }),
  handler(input, ctx) {
    const title = input.title.trim();
    const time = input.time ? normalizeClock(input.time) : undefined;
    assertEventNotPast(input.date, time, ctx);

    const existing = dbService.getEvents(ctx.userId).find(e =>
      normalizeText(e.title) === normalizeText(title) && e.date === input.date
    );
    if (existing) {
      return {
        data: { event: existing, notifications: notificationsFor(ctx, existing.id) },
        duplicate: true,
        recordId: existing.id,
        recordKind: 'event'
      };
    }

    const offsets = input.advance_notification_offsets_minutes && input.advance_notification_offsets_minutes.length > 0
      ? normalizeOffsets(input.advance_notification_offsets_minutes, [0])
      : undefined;

    const event = dbService.createEvent(ctx.userId, {
      title,
      date: input.date,
      time: time || NOT_SPECIFIED,
      location: input.location?.trim() || NOT_SPECIFIED,
      description: input.description || '',
      // Notifications for this event come from the notification engine, not from a linked
      // reminder record — the two entities stay separate.
      reminder_time: 'none',
      participants: input.participants || [],
      ...(offsets ? { advance_notification_offsets_minutes: offsets } : {})
    });

    if (!dbService.getEvents(ctx.userId).some(e => e.id === event.id)) {
      throw new ToolError('internal_error', 'The event could not be saved');
    }
    notificationScheduler.syncEvent(ctx.userId, event, ctx.now.instant);

    dbService.createNotificationHistory(ctx.userId, {
      type: 'EVENT',
      title: `Event added: ${event.title}`,
      description: `Scheduled for ${event.date}${time ? ` at ${time}` : ''}`,
      source_id: event.id,
      status: 'completed',
      metadata: { location: event.location, time: event.time }
    });

    return { data: { event, notifications: notificationsFor(ctx, event.id) }, recordId: event.id, recordKind: 'event' };
  }
};

const getEvent: ToolDefinition = {
  name: 'get_event',
  description: 'Fetch one of the student\'s events by id, with its pending notifications.',
  kind: 'read',
  inputSchema: z.object({ id: idField }),
  outputSchema: z.object({ event: EventRecord, notifications: z.array(NotificationView) }),
  handler(input, ctx) {
    const event = ownedEvent(ctx.userId, input.id);
    return { data: { event, notifications: notificationsFor(ctx, event.id) }, recordId: event.id, recordKind: 'event' };
  }
};

const listEvents: ToolDefinition = {
  name: 'list_events',
  description: 'List the student\'s events, optionally filtered by date range or search words. Upcoming events first.',
  kind: 'read',
  inputSchema: z.object({
    date_from: isoDateField.optional(),
    date_to: isoDateField.optional(),
    query: z.string().max(200).optional(),
    scope: z.enum(['upcoming', 'all']).optional(),
    limit: z.number().int().min(1).max(50).optional()
  }),
  outputSchema: z.object({ events: z.array(EventRecord), total: z.number() }),
  handler(input, ctx) {
    const scope = input.scope || 'upcoming';
    let events = dbService.getEvents(ctx.userId);
    if (scope === 'upcoming') events = events.filter(e => typeof e.date === 'string' && e.date >= ctx.now.date);
    if (input.date_from) events = events.filter(e => e.date >= input.date_from!);
    if (input.date_to) events = events.filter(e => e.date <= input.date_to!);
    if (input.query && input.query.trim()) {
      const needle = normalizeText(input.query);
      events = events.filter(e =>
        normalizeText(e.title).includes(needle) || relevanceScore(input.query!, `${e.title} ${e.description || ''} ${e.location || ''}`) > 0
      );
    }
    events = events.slice().sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    const limit = input.limit || 20;
    return { data: { events: events.slice(0, limit), total: events.length } };
  }
};

const updateEvent: ToolDefinition = {
  name: 'update_event',
  description: 'Change an existing event (name, date, time, location or advance notification offsets). Obsolete notifications are cancelled and new ones scheduled.',
  kind: 'write',
  inputSchema: z.object({
    id: idField,
    title: z.string().trim().min(1).max(200).optional(),
    date: isoDateField.optional(),
    time: clockTimeField.optional(),
    location: z.string().max(200).optional(),
    description: z.string().max(1000).optional(),
    advance_notification_offsets_minutes: offsetsField.optional()
  }).refine(
    v => ['title', 'date', 'time', 'location', 'description', 'advance_notification_offsets_minutes'].some(k => (v as any)[k] !== undefined),
    { message: 'at least one field to change is required' }
  ),
  outputSchema: z.object({
    event: EventRecord,
    previous: z.object({ title: z.string(), date: z.string(), time: z.string() }),
    notifications: z.array(NotificationView)
  }),
  handler(input, ctx) {
    const current = ownedEvent(ctx.userId, input.id);
    const previous = { title: current.title, date: current.date, time: current.time };

    const nextDate = input.date ?? current.date;
    const nextTime = input.time ? normalizeClock(input.time) : current.time;
    const moved = nextDate !== current.date || nextTime !== current.time;
    if (moved) assertEventNotPast(nextDate, nextTime, ctx);

    const updates: Partial<Event> = { updated_at: new Date().toISOString() };
    if (input.title !== undefined) updates.title = input.title.trim();
    if (input.location !== undefined) updates.location = input.location.trim() || NOT_SPECIFIED;
    if (input.description !== undefined) updates.description = input.description;
    if (input.advance_notification_offsets_minutes !== undefined) {
      updates.advance_notification_offsets_minutes = normalizeOffsets(input.advance_notification_offsets_minutes, [0]);
    }
    if (moved) {
      updates.date = nextDate;
      updates.time = nextTime;
    }

    const updated = dbService.updateEvent(ctx.userId, current.id, updates);
    if (!updated) throw new ToolError('internal_error', 'The event could not be updated');
    notificationScheduler.syncEvent(ctx.userId, updated, ctx.now.instant);

    dbService.createNotificationHistory(ctx.userId, {
      type: 'EVENT',
      title: `Event updated: ${updated.title}`,
      description: moved ? `Moved to ${updated.date}${isClockTime(updated.time) ? ` at ${updated.time}` : ''}` : 'Event details changed',
      source_id: updated.id,
      status: 'completed',
      metadata: { location: updated.location, time: updated.time }
    });

    return {
      data: { event: updated, previous, notifications: notificationsFor(ctx, updated.id) },
      recordId: updated.id,
      recordKind: 'event'
    };
  }
};

const deleteEvent: ToolDefinition = {
  name: 'delete_event',
  description: 'Delete one of the student\'s events and cancel its pending notifications.',
  kind: 'write',
  inputSchema: z.object({ id: idField }),
  outputSchema: z.object({ deleted: z.boolean(), event: EventRecord }),
  handler(input, ctx) {
    const event = ownedEvent(ctx.userId, input.id);
    const deleted = dbService.deleteEvent(ctx.userId, event.id);
    const stillThere = (dbService.getDb().events || []).some(e => e.id === event.id);
    if (!deleted || stillThere) throw new ToolError('internal_error', 'The event could not be deleted');
    notificationScheduler.cancelForSource(ctx.userId, 'event', event.id, 'record_deleted');

    dbService.createNotificationHistory(ctx.userId, {
      type: 'EVENT',
      title: 'Event Deleted',
      description: `Removed event: ${event.title}`,
      source_id: event.id,
      status: 'completed'
    });
    return { data: { deleted: true, event }, recordId: event.id, recordKind: 'event' };
  }
};

export const eventTools: ToolDefinition[] = [createEvent, getEvent, listEvents, updateEvent, deleteEvent];
