import crypto from 'crypto';
import { dbService, dbEvents } from '../server/db.js';
import { getAIConfig } from '../providers/modelConfig.js';
import { resolveUserTimezone } from '../memory/ContextManager.js';
import { isClockTime, isIsoDate, zonedDateTimeToUtc } from '../utils/timezone.js';
import type { Event, Reminder } from '../types/index.js';

/**
 * Persistent notification schedule.
 *
 * Each reminder or event owns a set of rows in `scheduled_notifications` — one per
 * notification offset (e.g. 60, 30 and 0 minutes before). Rows are derived from the record
 * and reconciled whenever the record changes:
 *
 *   - new / changed record  -> missing rows are added, rows that no longer apply are cancelled
 *   - deleted / completed   -> all pending rows are cancelled
 *
 * The schedule lives in the data store, not in process memory, so it survives restarts and
 * a notification is delivered by whichever worker tick first sees it due (see
 * jobs/NotificationWorker.ts). `dedupe_key` guarantees a given (record, offset, instant) is
 * scheduled — and therefore delivered — at most once.
 */

export type NotificationSource = 'reminder' | 'event';
export type NotificationStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'cancelled' | 'missed';

export interface ScheduledNotification {
  id: string;
  user_id: string;
  source_type: NotificationSource;
  source_id: string;
  offset_minutes: number;
  /** Real instant (ISO, UTC) at which this notification is due. */
  fire_at: string;
  timezone: string;
  title: string;
  body: string;
  status: NotificationStatus;
  attempts: number;
  next_attempt_at?: string;
  lease_until?: string;
  last_error?: string;
  dedupe_key: string;
  /** Set when the student's client has shown / dismissed the in-app notification. */
  acknowledged_at?: string;
  /** How it reached the student: 'client' (the open app fired it), 'in_app' (inbox), 'none'. */
  delivered_via?: string;
  created_at: string;
  delivered_at?: string;
  cancelled_reason?: string;
}

const MAX_OFFSET_MINUTES = 60 * 24 * 60; // 60 days

export function normalizeOffsets(input: unknown, fallback: number[]): number[] {
  const source = Array.isArray(input) && input.length > 0 ? input : fallback;
  const unique = new Set<number>();
  for (const value of source) {
    const minutes = Math.round(Number(value));
    if (Number.isFinite(minutes) && minutes >= 0 && minutes <= MAX_OFFSET_MINUTES) unique.add(minutes);
  }
  if (unique.size === 0) unique.add(0);
  return [...unique].sort((a, b) => b - a).slice(0, 8);
}

export function describeOffset(minutes: number): string {
  if (minutes <= 0) return 'now';
  if (minutes % 10080 === 0) return minutes === 10080 ? '1 week' : `${minutes / 10080} weeks`;
  if (minutes % 1440 === 0) return minutes === 1440 ? '1 day' : `${minutes / 1440} days`;
  if (minutes % 60 === 0) return minutes === 60 ? '1 hour' : `${minutes / 60} hours`;
  if (minutes > 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
  return `${minutes} minutes`;
}

function newId(): string {
  return `sn-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

interface DesiredNotification {
  offset_minutes: number;
  fire_at: string;
  title: string;
  body: string;
  /**
   * False when the moment has already passed: such a notification is not worth creating,
   * but a row that already exists for it stays valid (it may be due and awaiting delivery).
   */
  creatable: boolean;
}

function reminderIsSchedulable(reminder: Reminder): boolean {
  if (reminder.active === false) return false;
  return !['completed', 'cancelled', 'archived', 'triggered', 'draft'].includes(reminder.status || 'scheduled');
}

function reminderBaseInstant(reminder: Reminder, timezone: string): Date | null {
  if (reminder.scheduled_at) {
    const absolute = new Date(reminder.scheduled_at);
    if (!Number.isNaN(absolute.getTime())) return absolute;
  }
  if (!isIsoDate(reminder.date) || !isClockTime(reminder.time)) return null;
  return zonedDateTimeToUtc(reminder.date, reminder.time, timezone);
}

function desiredForReminder(reminder: Reminder, timezone: string, now: number): DesiredNotification[] {
  if (!reminderIsSchedulable(reminder)) return [];
  const base = reminderBaseInstant(reminder, timezone);
  if (!base) return [];
  const offsets = normalizeOffsets((reminder as any).notification_offsets_minutes, getAIConfig().notifications.defaultReminderOffsetsMinutes);
  // The reminder itself (offset 0) is always part of the schedule.
  if (!offsets.includes(0)) offsets.push(0);

  const desired: DesiredNotification[] = [];
  for (const offset of offsets) {
    const fireAt = base.getTime() - offset * 60000;
    desired.push({
      offset_minutes: offset,
      fire_at: new Date(fireAt).toISOString(),
      title: offset === 0 ? `Reminder: ${reminder.title}` : `In ${describeOffset(offset)}: ${reminder.title}`,
      body: offset === 0
        ? (reminder.description || `It is time: ${reminder.title}.`)
        : `Coming up at ${reminder.time} on ${reminder.date}.`,
      // An advance notice whose moment has already passed is pointless to create;
      // the reminder itself (offset 0) is always scheduled.
      creatable: offset === 0 || fireAt > now
    });
  }
  return desired;
}

function eventBaseInstant(event: Event, timezone: string): { instant: Date; hasTime: boolean } | null {
  if (!isIsoDate(event.date)) return null;
  const hasTime = isClockTime(event.time);
  const hour = String(getAIConfig().notifications.untimedEventHour).padStart(2, '0');
  const instant = zonedDateTimeToUtc(event.date, hasTime ? event.time : `${hour}:00`, timezone);
  return instant ? { instant, hasTime } : null;
}

function desiredForEvent(event: Event, timezone: string, now: number): DesiredNotification[] {
  const base = eventBaseInstant(event, timezone);
  if (!base) return [];
  const offsets = normalizeOffsets((event as any).advance_notification_offsets_minutes, getAIConfig().notifications.defaultEventOffsetsMinutes);
  const when = base.hasTime ? `${event.date} at ${event.time}` : event.date;
  const where = event.location && !['Not specified', 'TBD', ''].includes(event.location) ? ` — ${event.location}` : '';

  const desired: DesiredNotification[] = [];
  for (const offset of offsets) {
    const fireAt = base.instant.getTime() - offset * 60000;
    desired.push({
      offset_minutes: offset,
      fire_at: new Date(fireAt).toISOString(),
      title: offset === 0 ? `Today: ${event.title}` : `In ${describeOffset(offset)}: ${event.title}`,
      body: `${event.title} — ${when}${where}`,
      // Never create a notice for a moment that is already behind us.
      creatable: fireAt > now
    });
  }
  return desired;
}

function reconcile(
  userId: string,
  sourceType: NotificationSource,
  sourceId: string,
  timezone: string,
  desired: DesiredNotification[]
): { added: number; cancelled: number } {
  return dbService.transact(db => {
    if (!db.scheduled_notifications) db.scheduled_notifications = [];
    const rows: ScheduledNotification[] = db.scheduled_notifications;
    const mine = rows.filter(r => r.source_type === sourceType && r.source_id === sourceId && r.user_id === userId);
    const desiredKeys = new Map(desired.map(d => [`${sourceType}:${sourceId}:${d.offset_minutes}:${d.fire_at}`, d]));

    let cancelled = 0;
    for (const row of mine) {
      // Rows being delivered right now are left to the worker that holds their lease.
      if (row.status === 'pending' && !desiredKeys.has(row.dedupe_key)) {
        row.status = 'cancelled';
        row.cancelled_reason = 'superseded';
        cancelled++;
      }
    }

    let added = 0;
    for (const [key, item] of desiredKeys) {
      const row = mine.find(r => r.dedupe_key === key);
      if (row) {
        // Same record, same offset, same instant: one row, whatever happens.
        if (row.status === 'pending') {
          row.title = item.title;
          row.body = item.body;
        } else if (row.status === 'cancelled' && item.creatable) {
          // The record is live again with the same schedule (e.g. a paused reminder was
          // re-activated): the cancelled row comes back instead of a duplicate being added.
          row.status = 'pending';
          row.title = item.title;
          row.body = item.body;
          row.attempts = 0;
          delete row.cancelled_reason;
          delete row.next_attempt_at;
          delete row.last_error;
          added++;
        }
        // Delivered, failed or missed rows are final: never re-sent.
        continue;
      }
      if (!item.creatable) continue;
      rows.push({
        id: newId(),
        user_id: userId,
        source_type: sourceType,
        source_id: sourceId,
        offset_minutes: item.offset_minutes,
        fire_at: item.fire_at,
        timezone,
        title: item.title,
        body: item.body,
        status: 'pending',
        attempts: 0,
        dedupe_key: key,
        created_at: new Date().toISOString()
      });
      added++;
    }
    return { added, cancelled };
  });
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Creates the next occurrence of a recurring reminder once the current one has fired.
 * Guarded twice against duplicates: a marker on the fired reminder, and a lookup for an
 * identical future occurrence.
 */
function spawnNextOccurrence(userId: string, reminder: Reminder): void {
  if (!reminder.repeat || reminder.repeat === 'none') return;
  if ((reminder as any).recurrence_spawned) return;
  if (!isIsoDate(reminder.date)) return;

  const [year, month, day] = reminder.date.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day));
  if (reminder.repeat === 'daily') next.setUTCDate(next.getUTCDate() + 1);
  else if (reminder.repeat === 'weekly') next.setUTCDate(next.getUTCDate() + 7);
  else if (reminder.repeat === 'monthly') next.setUTCMonth(next.getUTCMonth() + 1);
  else return;
  const nextDate = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;

  // Mark first: the update re-enters syncReminder, which must see the marker.
  dbService.updateReminder(userId, reminder.id, { recurrence_spawned: true } as any);

  const alreadyThere = dbService.getReminders(userId).some(r =>
    r.id !== reminder.id && r.title === reminder.title && r.date === nextDate && r.time === reminder.time && r.active !== false
  );
  if (alreadyThere) return;

  dbService.createReminder(userId, {
    title: reminder.title,
    description: reminder.description,
    date: nextDate,
    time: reminder.time,
    repeat: reminder.repeat,
    priority: reminder.priority,
    voice_notification: reminder.voice_notification,
    active: true,
    category: reminder.category,
    status: 'scheduled',
    selected_actions: reminder.selected_actions,
    sound_enabled: reminder.sound_enabled,
    sound_name: reminder.sound_name,
    voice_speed: reminder.voice_speed,
    voice_name: reminder.voice_name,
    ...((reminder as any).notification_offsets_minutes ? { notification_offsets_minutes: (reminder as any).notification_offsets_minutes } : {})
  } as any);
}

export const notificationScheduler = {
  syncReminder(userId: string, reminder: Reminder, now: Date = new Date()): { added: number; cancelled: number } {
    if (reminder.status === 'triggered') {
      // The reminder has fired — either the student's open app raised it, or the worker did.
      const cancelled = dbService.transact(db => {
        let count = 0;
        for (const row of (db.scheduled_notifications || []) as ScheduledNotification[]) {
          if (row.user_id !== userId || row.source_type !== 'reminder' || row.source_id !== reminder.id) continue;
          if (row.status !== 'pending') continue;
          if (row.offset_minutes === 0) {
            row.status = 'delivered';
            row.delivered_via = 'client';
            row.delivered_at = now.toISOString();
            row.acknowledged_at = now.toISOString();
          } else {
            row.status = 'cancelled';
            row.cancelled_reason = 'reminder_fired';
            count++;
          }
        }
        return count;
      });
      spawnNextOccurrence(userId, reminder);
      return { added: 0, cancelled };
    }
    const timezone = resolveUserTimezone(userId);
    return reconcile(userId, 'reminder', reminder.id, timezone, desiredForReminder(reminder, timezone, now.getTime()));
  },

  syncEvent(userId: string, event: Event, now: Date = new Date()): { added: number; cancelled: number } {
    const timezone = resolveUserTimezone(userId);
    return reconcile(userId, 'event', event.id, timezone, desiredForEvent(event, timezone, now.getTime()));
  },

  cancelForSource(userId: string, sourceType: NotificationSource, sourceId: string, reason: string): number {
    return dbService.transact(db => {
      let cancelled = 0;
      for (const row of (db.scheduled_notifications || []) as ScheduledNotification[]) {
        if (row.user_id === userId && row.source_type === sourceType && row.source_id === sourceId &&
            (row.status === 'pending' || row.status === 'delivering')) {
          row.status = 'cancelled';
          row.cancelled_reason = reason;
          cancelled++;
        }
      }
      return cancelled;
    });
  },

  listForSource(userId: string, sourceType: NotificationSource, sourceId: string): ScheduledNotification[] {
    const rows: ScheduledNotification[] = dbService.getDb().scheduled_notifications || [];
    return rows
      .filter(r => r.user_id === userId && r.source_type === sourceType && r.source_id === sourceId)
      .sort((a, b) => a.fire_at.localeCompare(b.fire_at));
  },

  /**
   * Rebuilds the schedule from the records themselves. Run at boot and periodically so
   * records created before this engine existed, or edited while the server was down, are
   * always covered. Idempotent.
   */
  reconcileAll(now: Date = new Date()): { reminders: number; events: number } {
    const db = dbService.getDb();
    let reminders = 0;
    let events = 0;
    for (const reminder of db.reminders || []) {
      if (!reminder?.id || !reminder.user_id) continue;
      this.syncReminder(reminder.user_id, reminder, now);
      reminders++;
    }
    for (const event of db.events || []) {
      if (!event?.id || !event.user_id) continue;
      this.syncEvent(event.user_id, event, now);
      events++;
    }
    return { reminders, events };
  },

  /** Delivered in-app notifications the student's client has not shown yet. */
  listUnacknowledged(userId: string, limit = 20): ScheduledNotification[] {
    const rows: ScheduledNotification[] = dbService.getDb().scheduled_notifications || [];
    return rows
      .filter(r => r.user_id === userId && r.status === 'delivered' && r.delivered_via === 'in_app' && !r.acknowledged_at)
      .sort((a, b) => a.fire_at.localeCompare(b.fire_at))
      .slice(0, limit);
  },

  acknowledge(userId: string, ids: string[]): number {
    if (!Array.isArray(ids) || ids.length === 0) return 0;
    const wanted = new Set(ids.map(String));
    return dbService.transact(db => {
      let count = 0;
      for (const row of (db.scheduled_notifications || []) as ScheduledNotification[]) {
        if (row.user_id === userId && wanted.has(row.id) && !row.acknowledged_at) {
          row.acknowledged_at = new Date().toISOString();
          count++;
        }
      }
      return count;
    });
  }
};

let attached = false;

/**
 * Subscribes the scheduler to record changes. Called once at server start (and by tests).
 * Every write path — REST controllers, orchestration tools, legacy action engine — goes
 * through dbService, so this single subscription covers all of them.
 */
export function attachNotificationScheduler(): void {
  if (attached) return;
  attached = true;
  dbEvents.on('reminder:changed', (userId: string, reminder: Reminder) => {
    notificationScheduler.syncReminder(userId, reminder);
  });
  dbEvents.on('reminder:deleted', (userId: string, reminderId: string) => {
    notificationScheduler.cancelForSource(userId, 'reminder', reminderId, 'record_deleted');
  });
  dbEvents.on('event:changed', (userId: string, event: Event) => {
    notificationScheduler.syncEvent(userId, event);
  });
  dbEvents.on('event:deleted', (userId: string, eventId: string) => {
    notificationScheduler.cancelForSource(userId, 'event', eventId, 'record_deleted');
  });
}
