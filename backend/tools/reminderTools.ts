import { z } from 'zod';
import { dbService } from '../server/db.js';
import { notificationScheduler, normalizeOffsets } from '../services/NotificationScheduler.js';
import type { Reminder } from '../types/index.js';
import { ToolDefinition, ToolError, ToolContext } from './ToolRegistry.js';
import {
  assertNotInPast, clockTimeField, idField, isoDateField, normalizeClock, normalizeText,
  offsetsField, priorityField, repeatField
} from './shared.js';
import { relevanceScore } from '../memory/relevance.js';

const ReminderRecord = z.looseObject({
  id: z.string(),
  title: z.string(),
  date: z.string(),
  time: z.string()
});

const NotificationView = z.object({
  offset_minutes: z.number(),
  fire_at: z.string(),
  status: z.string()
});

const ConflictView = z.object({
  kind: z.enum(['reminder', 'event']),
  id: z.string(),
  title: z.string(),
  time: z.string()
});

export function isActiveReminder(reminder: Reminder): boolean {
  return reminder.active !== false && !['completed', 'cancelled', 'archived', 'triggered'].includes(reminder.status || '');
}

function ownedReminder(userId: string, id: string): Reminder {
  const reminder = (dbService.getDb().reminders || []).find(r => r.id === id && r.user_id === userId);
  // Same answer whether the id is unknown or belongs to someone else: no existence leak.
  if (!reminder) throw new ToolError('not_found', 'Reminder not found');
  return reminder;
}

function notificationsFor(ctx: ToolContext, reminderId: string) {
  return notificationScheduler
    .listForSource(ctx.userId, 'reminder', reminderId)
    .filter(n => n.status === 'pending' || n.status === 'delivering')
    .map(n => ({ offset_minutes: n.offset_minutes, fire_at: n.fire_at, status: n.status }));
}

function findConflicts(ctx: ToolContext, date: string, time: string, excludeId?: string) {
  const conflicts: Array<z.infer<typeof ConflictView>> = [];
  for (const other of dbService.getReminders(ctx.userId)) {
    if (other.id !== excludeId && isActiveReminder(other) && other.date === date && other.time === time) {
      conflicts.push({ kind: 'reminder', id: other.id, title: other.title, time: other.time });
    }
  }
  for (const event of dbService.getEvents(ctx.userId)) {
    if (event.date === date && event.time === time) {
      conflicts.push({ kind: 'event', id: event.id, title: event.title, time: event.time });
    }
  }
  return conflicts.slice(0, 5);
}

const createReminder: ToolDefinition = {
  name: 'create_reminder',
  description: 'Create a reminder for something the student must do, at a specific date and time. Optionally with several notifications ahead of time.',
  kind: 'write',
  inputSchema: z.object({
    title: z.string().trim().min(1).max(200),
    date: isoDateField,
    time: clockTimeField,
    description: z.string().max(1000).optional(),
    repeat: repeatField.optional(),
    priority: priorityField.optional(),
    category: z.string().max(60).optional(),
    notification_offsets_minutes: offsetsField.optional()
  }),
  outputSchema: z.object({
    reminder: ReminderRecord,
    notifications: z.array(NotificationView),
    conflicts: z.array(ConflictView)
  }),
  handler(input, ctx) {
    const title = input.title.trim();
    const time = normalizeClock(input.time);
    assertNotInPast(input.date, time, ctx, 'reminder');

    const existing = dbService.getReminders(ctx.userId).find(r =>
      isActiveReminder(r) && normalizeText(r.title) === normalizeText(title) && r.date === input.date && r.time === time
    );
    if (existing) {
      return {
        data: { reminder: existing, notifications: notificationsFor(ctx, existing.id), conflicts: [] },
        duplicate: true,
        recordId: existing.id,
        recordKind: 'reminder'
      };
    }

    const offsets = input.notification_offsets_minutes && input.notification_offsets_minutes.length > 0
      ? normalizeOffsets(input.notification_offsets_minutes, [0])
      : undefined;

    const reminder = dbService.createReminder(ctx.userId, {
      title,
      description: input.description || '',
      date: input.date,
      time,
      repeat: input.repeat || 'none',
      priority: input.priority || 'medium',
      voice_notification: true,
      active: true,
      category: input.category || 'General',
      status: 'scheduled',
      sound_enabled: true,
      sound_name: 'default',
      voice_speed: 1.0,
      voice_name: 'default',
      ...(offsets ? { notification_offsets_minutes: offsets } : {})
    });

    // Never report success on a write that cannot be read back.
    if (!dbService.getReminders(ctx.userId).some(r => r.id === reminder.id)) {
      throw new ToolError('internal_error', 'The reminder could not be saved');
    }
    notificationScheduler.syncReminder(ctx.userId, reminder, ctx.now.instant);

    dbService.createNotificationHistory(ctx.userId, {
      type: 'REMINDER',
      title: `Reminder Created: "${reminder.title}"`,
      description: `Scheduled for ${reminder.date} at ${reminder.time}`,
      source_id: reminder.id,
      status: 'completed'
    });

    return {
      data: {
        reminder,
        notifications: notificationsFor(ctx, reminder.id),
        conflicts: findConflicts(ctx, reminder.date, reminder.time, reminder.id)
      },
      recordId: reminder.id,
      recordKind: 'reminder'
    };
  }
};

const getReminder: ToolDefinition = {
  name: 'get_reminder',
  description: 'Fetch one of the student\'s reminders by id, with its pending notifications.',
  kind: 'read',
  inputSchema: z.object({ id: idField }),
  outputSchema: z.object({ reminder: ReminderRecord, notifications: z.array(NotificationView) }),
  handler(input, ctx) {
    const reminder = ownedReminder(ctx.userId, input.id);
    return { data: { reminder, notifications: notificationsFor(ctx, reminder.id) }, recordId: reminder.id, recordKind: 'reminder' };
  }
};

const listReminders: ToolDefinition = {
  name: 'list_reminders',
  description: 'List the student\'s reminders, optionally filtered by date range or search words. Upcoming reminders first.',
  kind: 'read',
  inputSchema: z.object({
    date_from: isoDateField.optional(),
    date_to: isoDateField.optional(),
    query: z.string().max(200).optional(),
    scope: z.enum(['upcoming', 'all']).optional(),
    limit: z.number().int().min(1).max(50).optional()
  }),
  outputSchema: z.object({ reminders: z.array(ReminderRecord), total: z.number() }),
  handler(input, ctx) {
    const scope = input.scope || 'upcoming';
    let reminders = dbService.getReminders(ctx.userId);
    if (scope === 'upcoming') {
      reminders = reminders.filter(r => isActiveReminder(r) && typeof r.date === 'string' && r.date >= ctx.now.date);
    }
    if (input.date_from) reminders = reminders.filter(r => r.date >= input.date_from!);
    if (input.date_to) reminders = reminders.filter(r => r.date <= input.date_to!);
    if (input.query && input.query.trim()) {
      const needle = normalizeText(input.query);
      reminders = reminders.filter(r =>
        normalizeText(r.title).includes(needle) || relevanceScore(input.query!, `${r.title} ${r.description || ''}`) > 0
      );
    }
    reminders = reminders.slice().sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    const limit = input.limit || 20;
    return { data: { reminders: reminders.slice(0, limit), total: reminders.length } };
  }
};

const updateReminder: ToolDefinition = {
  name: 'update_reminder',
  description: 'Change an existing reminder (title, date, time, repeat, priority or notification offsets). Obsolete notifications are cancelled and new ones scheduled.',
  kind: 'write',
  inputSchema: z.object({
    id: idField,
    title: z.string().trim().min(1).max(200).optional(),
    date: isoDateField.optional(),
    time: clockTimeField.optional(),
    description: z.string().max(1000).optional(),
    repeat: repeatField.optional(),
    priority: priorityField.optional(),
    notification_offsets_minutes: offsetsField.optional()
  }).refine(
    v => ['title', 'date', 'time', 'description', 'repeat', 'priority', 'notification_offsets_minutes'].some(k => (v as any)[k] !== undefined),
    { message: 'at least one field to change is required' }
  ),
  outputSchema: z.object({
    reminder: ReminderRecord,
    previous: z.object({ title: z.string(), date: z.string(), time: z.string() }),
    notifications: z.array(NotificationView),
    conflicts: z.array(ConflictView)
  }),
  handler(input, ctx) {
    const current = ownedReminder(ctx.userId, input.id);
    const previous = { title: current.title, date: current.date, time: current.time };

    const nextDate = input.date ?? current.date;
    const nextTime = input.time ? normalizeClock(input.time) : current.time;
    const moved = nextDate !== current.date || nextTime !== current.time;
    if (moved) assertNotInPast(nextDate, nextTime, ctx, 'reminder');

    const updates: Partial<Reminder> = { updated_at: new Date().toISOString() };
    if (input.title !== undefined) updates.title = input.title.trim();
    if (input.description !== undefined) updates.description = input.description;
    if (input.repeat !== undefined) updates.repeat = input.repeat;
    if (input.priority !== undefined) updates.priority = input.priority;
    if (input.notification_offsets_minutes !== undefined) {
      updates.notification_offsets_minutes = normalizeOffsets(input.notification_offsets_minutes, [0]);
    }
    if (moved) {
      updates.date = nextDate;
      updates.time = nextTime;
      // Moving a reminder to a new future moment makes it live again.
      updates.status = 'scheduled';
      updates.active = true;
      updates.recurrence_spawned = false;
    }

    const updated = dbService.updateReminder(ctx.userId, current.id, updates);
    if (!updated) throw new ToolError('internal_error', 'The reminder could not be updated');
    notificationScheduler.syncReminder(ctx.userId, updated, ctx.now.instant);

    dbService.createNotificationHistory(ctx.userId, {
      type: 'REMINDER',
      title: `Reminder Updated: "${updated.title}"`,
      description: moved ? `Moved to ${updated.date} at ${updated.time}` : 'Reminder details changed',
      source_id: updated.id,
      status: 'completed'
    });

    return {
      data: {
        reminder: updated,
        previous,
        notifications: notificationsFor(ctx, updated.id),
        conflicts: moved ? findConflicts(ctx, updated.date, updated.time, updated.id) : []
      },
      recordId: updated.id,
      recordKind: 'reminder'
    };
  }
};

const deleteReminder: ToolDefinition = {
  name: 'delete_reminder',
  description: 'Delete one of the student\'s reminders and cancel its pending notifications.',
  kind: 'write',
  inputSchema: z.object({ id: idField }),
  outputSchema: z.object({ deleted: z.boolean(), reminder: ReminderRecord }),
  handler(input, ctx) {
    const reminder = ownedReminder(ctx.userId, input.id);
    const deleted = dbService.deleteReminder(ctx.userId, reminder.id);
    const stillThere = (dbService.getDb().reminders || []).some(r => r.id === reminder.id);
    if (!deleted || stillThere) throw new ToolError('internal_error', 'The reminder could not be deleted');
    notificationScheduler.cancelForSource(ctx.userId, 'reminder', reminder.id, 'record_deleted');

    dbService.createNotificationHistory(ctx.userId, {
      type: 'REMINDER',
      title: 'Reminder Deleted',
      description: `Removed reminder: ${reminder.title}`,
      source_id: reminder.id,
      status: 'completed'
    });
    return { data: { deleted: true, reminder }, recordId: reminder.id, recordKind: 'reminder' };
  }
};

export const reminderTools: ToolDefinition[] = [createReminder, getReminder, listReminders, updateReminder, deleteReminder];
