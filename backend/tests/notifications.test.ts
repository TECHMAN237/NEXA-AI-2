import './setup.js';
import { test, describe, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, createUser, today } from './helpers.js';
import { dbService } from '../server/db.js';
import {
  attachNotificationScheduler, notificationScheduler, normalizeOffsets, describeOffset, ScheduledNotification
} from '../services/NotificationScheduler.js';
import { NotificationWorker } from '../jobs/NotificationWorker.js';
import { addDays, getZonedNow, timezoneOffsetMinutes, zonedDateTimeToUtc } from '../utils/timezone.js';
import { resetAIConfig } from '../providers/modelConfig.js';
import { TEST_TIMEZONE } from './setup.js';

const MINUTE = 60 * 1000;

function rows(userId: string, sourceId?: string): ScheduledNotification[] {
  const all: ScheduledNotification[] = dbService.getDb().scheduled_notifications || [];
  return all
    .filter(r => r.user_id === userId && (!sourceId || r.source_id === sourceId))
    .sort((a, b) => a.fire_at.localeCompare(b.fire_at));
}

function pending(userId: string, sourceId?: string): ScheduledNotification[] {
  return rows(userId, sourceId).filter(r => r.status === 'pending');
}

function createReminder(userId: string, date: string, time: string, extra: Record<string, unknown> = {}) {
  return dbService.createReminder(userId, {
    title: 'Study CSC305', description: '', date, time, repeat: 'none', priority: 'medium',
    voice_notification: true, active: true, status: 'scheduled', ...extra
  } as any);
}

function deliveryLogs(notificationId: string): any[] {
  return (dbService.getDb().notification_delivery_logs || []).filter((l: any) => l.notification_id === notificationId);
}

describe('notification scheduling', () => {
  before(() => {
    attachNotificationScheduler();
  });

  test('offset helpers', () => {
    assert.deepEqual(normalizeOffsets([30, 60, 60, 0, -5, 'x'], [0]), [60, 30, 0]);
    assert.deepEqual(normalizeOffsets(undefined, [0]), [0]);
    assert.equal(describeOffset(4320), '3 days');
    assert.equal(describeOffset(60), '1 hour');
    assert.equal(describeOffset(30), '30 minutes');
  });

  test('a reminder gets one notification by default — three are never assumed', () => {
    const user = createUser();
    const reminder = createReminder(user, addDays(today(), 10), '18:30');
    const scheduled = pending(user, reminder.id);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].offset_minutes, 0);
  });

  test('18:30 with offsets 60/30/0 notifies at 17:30, 18:00 and 18:30 in the student\'s timezone', () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '18:30', { notification_offsets_minutes: [60, 30, 0] });
    const scheduled = pending(user, reminder.id);
    assert.equal(scheduled.length, 3);

    const base = zonedDateTimeToUtc(date, '18:30', TEST_TIMEZONE)!;
    assert.deepEqual(scheduled.map(r => r.offset_minutes), [60, 30, 0]);
    assert.deepEqual(
      scheduled.map(r => new Date(r.fire_at).getTime()),
      [base.getTime() - 60 * MINUTE, base.getTime() - 30 * MINUTE, base.getTime()]
    );
    // Africa/Douala is UTC+1: 18:30 local is 17:30 UTC.
    assert.equal(base.toISOString().slice(11, 16), '17:30');
    for (const row of scheduled) {
      const local = getZonedNow(TEST_TIMEZONE, new Date(row.fire_at)).time;
      assert.ok(['17:30', '18:00', '18:30'].includes(local), `fires at ${local} local`);
    }
  });

  test('changing the time cancels the obsolete notifications and schedules new ones', () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '18:30', { notification_offsets_minutes: [60, 0] });
    const before = pending(user, reminder.id).map(r => r.id);
    assert.equal(before.length, 2);

    dbService.updateReminder(user, reminder.id, { time: '20:00' });
    const all = rows(user, reminder.id);
    const cancelled = all.filter(r => r.status === 'cancelled');
    const live = all.filter(r => r.status === 'pending');
    assert.deepEqual(cancelled.map(r => r.id).sort(), before.slice().sort(), 'the old schedule is cancelled');
    assert.equal(live.length, 2);
    const base = zonedDateTimeToUtc(date, '20:00', TEST_TIMEZONE)!.getTime();
    assert.deepEqual(live.map(r => new Date(r.fire_at).getTime()), [base - 60 * MINUTE, base]);
  });

  test('deleting, completing or deactivating a reminder cancels everything pending', () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const deleted = createReminder(user, date, '09:00', { notification_offsets_minutes: [30, 0] });
    dbService.deleteReminder(user, deleted.id);
    assert.equal(pending(user, deleted.id).length, 0);

    const completed = createReminder(user, date, '10:00');
    dbService.updateReminder(user, completed.id, { status: 'completed', active: false });
    assert.equal(pending(user, completed.id).length, 0);

    const paused = createReminder(user, date, '11:00');
    dbService.updateReminder(user, paused.id, { active: false });
    assert.equal(pending(user, paused.id).length, 0);
    dbService.updateReminder(user, paused.id, { active: true });
    assert.equal(pending(user, paused.id).length, 1, 're-activating restores the schedule');
    assert.equal(rows(user, paused.id).length, 1, 'the same row is revived — no duplicate is added');
  });

  test('a periodic re-sync never cancels a notification that is due and awaiting delivery', () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '18:30', { notification_offsets_minutes: [60, 0] });
    const base = zonedDateTimeToUtc(date, '18:30', TEST_TIMEZONE)!.getTime();
    // Re-sync at a moment when the one-hour notice is already due but not yet delivered.
    notificationScheduler.syncReminder(user, reminder, new Date(base - 59 * MINUTE));
    notificationScheduler.reconcileAll(new Date(base - 58 * MINUTE));
    assert.deepEqual(pending(user, reminder.id).map(r => r.offset_minutes), [60, 0]);
  });

  test('re-syncing is idempotent: no duplicate rows, however often it runs', () => {
    const user = createUser();
    const reminder = createReminder(user, addDays(today(), 10), '18:30', { notification_offsets_minutes: [60, 30, 0] });
    for (let i = 0; i < 5; i++) notificationScheduler.syncReminder(user, dbService.getReminders(user)[0]);
    notificationScheduler.reconcileAll();
    notificationScheduler.reconcileAll();
    assert.equal(rows(user, reminder.id).length, 3);
    assert.equal(new Set(rows(user, reminder.id).map(r => r.dedupe_key)).size, 3);
  });

  test('an advance notice whose moment has already passed is not scheduled; the reminder itself still is', () => {
    const user = createUser();
    const now = getZonedNow(TEST_TIMEZONE);
    const soon = getZonedNow(TEST_TIMEZONE, new Date(now.instant.getTime() + 20 * MINUTE));
    const reminder = createReminder(user, soon.date, soon.time, { notification_offsets_minutes: [60, 10, 0] });
    assert.deepEqual(pending(user, reminder.id).map(r => r.offset_minutes), [10, 0]);
  });

  test('the student\'s own timezone decides the instant, wherever the server runs', () => {
    const user = createUser();
    dbService.updateProfile(user, { detected_timezone: 'America/New_York' } as any);
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '18:30');
    const row = pending(user, reminder.id)[0];
    assert.equal(row.timezone, 'America/New_York');
    const offset = timezoneOffsetMinutes('America/New_York', new Date(row.fire_at));
    const expected = Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), 18, 30) - offset * MINUTE;
    assert.equal(new Date(row.fire_at).getTime(), expected);
    assert.ok(offset === -300 || offset === -240, 'New York is UTC-5 or UTC-4');
  });

  test('events get advance notices days ahead plus one on the day, and stay separate from reminders', () => {
    const user = createUser();
    const date = addDays(today(), 20);
    const event = dbService.createEvent(user, {
      title: 'Majestical Night', date, time: '15:00', location: 'Not specified', description: '', reminder_time: 'none', participants: []
    });
    const scheduled = pending(user, event.id);
    assert.deepEqual(scheduled.map(r => r.offset_minutes), [4320, 1440, 0], 'three days before, one day before, on the day');
    assert.ok(scheduled.every(r => r.source_type === 'event'));
    const base = zonedDateTimeToUtc(date, '15:00', TEST_TIMEZONE)!.getTime();
    assert.equal(new Date(scheduled[0].fire_at).getTime(), base - 4320 * MINUTE);
    assert.match(scheduled[0].title, /In 3 days: Majestical Night/);
    assert.match(scheduled[2].title, /Today: Majestical Night/);
    assert.equal(dbService.getReminders(user).length, 0, 'no reminder record is created for an event');
  });

  test('event notification offsets are configurable per event, and follow date changes', () => {
    const user = createUser();
    const date = addDays(today(), 20);
    const event = dbService.createEvent(user, {
      title: 'Hackathon', date, time: '09:00', location: 'Lab 2', description: '', reminder_time: 'none', participants: [],
      advance_notification_offsets_minutes: [10080, 120]
    } as any);
    assert.deepEqual(pending(user, event.id).map(r => r.offset_minutes), [10080, 120]);

    const moved = addDays(today(), 25);
    dbService.updateEvent(user, event.id, { date: moved });
    const live = pending(user, event.id);
    assert.equal(live.length, 2);
    assert.equal(new Date(live[1].fire_at).getTime(), zonedDateTimeToUtc(moved, '09:00', TEST_TIMEZONE)!.getTime() - 120 * MINUTE);
    assert.equal(rows(user, event.id).filter(r => r.status === 'cancelled').length, 2);

    dbService.deleteEvent(user, event.id);
    assert.equal(pending(user, event.id).length, 0);
  });

  test('an event without a time is notified on the morning of the day', () => {
    const user = createUser();
    const date = addDays(today(), 20);
    const event = dbService.createEvent(user, {
      title: 'Open day', date, time: 'Not specified', location: 'Not specified', description: '', reminder_time: 'none', participants: []
    });
    const onTheDay = pending(user, event.id).find(r => r.offset_minutes === 0)!;
    assert.equal(getZonedNow(TEST_TIMEZONE, new Date(onTheDay.fire_at)).time, '08:00');
    assert.equal(getZonedNow(TEST_TIMEZONE, new Date(onTheDay.fire_at)).date, date);
  });
});

describe('notification delivery worker', () => {
  before(() => {
    attachNotificationScheduler();
  });

  // The worker is global (it serves every user), so each test starts from an empty
  // schedule: no seed records and nothing left over from the previous test.
  beforeEach(() => {
    dbService.transact(db => {
      db.reminders = [];
      db.events = [];
      db.scheduled_notifications = [];
      db.notification_delivery_logs = [];
    });
  });

  test('each notification is delivered once, at its time, and recorded', async () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '18:30', { notification_offsets_minutes: [60, 30, 0] });
    const base = zonedDateTimeToUtc(date, '18:30', TEST_TIMEZONE)!.getTime();
    const worker = new NotificationWorker();

    assert.deepEqual(await worker.tick(new Date(base - 61 * MINUTE)), { delivered: 0, retried: 0, failed: 0, missed: 0 }, 'nothing is early');

    const first = await worker.tick(new Date(base - 60 * MINUTE + 1000));
    assert.equal(first.delivered, 1);
    const again = await worker.tick(new Date(base - 60 * MINUTE + 5000));
    assert.equal(again.delivered, 0, 'a delivered notification is never sent twice');

    const inbox = notificationScheduler.listUnacknowledged(user);
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].title, /In 1 hour: Study CSC305/);
    assert.equal(dbService.getReminders(user)[0].status, 'scheduled', 'an advance notice does not fire the reminder itself');

    const second = await worker.tick(new Date(base - 30 * MINUTE + 1000));
    assert.equal(second.delivered, 1);

    // The reminder itself: an open client gets a short head start to raise its own alert.
    assert.equal((await worker.tick(new Date(base + 5000))).delivered, 0);
    const third = await worker.tick(new Date(base + 20000));
    assert.equal(third.delivered, 1);
    assert.equal(dbService.getReminders(user).find(r => r.id === reminder.id)!.status, 'triggered');

    const all = rows(user, reminder.id);
    assert.ok(all.every(r => r.status === 'delivered' && r.attempts === 1));
    for (const row of all) {
      const logs = deliveryLogs(row.id);
      assert.equal(logs.length, 1);
      assert.equal(logs[0].status, 'delivered');
      assert.notEqual(logs[0].user_ref, user, 'delivery logs carry a hashed user reference');
    }

    assert.equal(notificationScheduler.listUnacknowledged(user).length, 3);
    assert.equal(notificationScheduler.acknowledge(user, notificationScheduler.listUnacknowledged(user).map(n => n.id)), 3);
    assert.equal(notificationScheduler.listUnacknowledged(user).length, 0);
    assert.equal((await worker.tick(new Date(base + 10 * MINUTE))).delivered, 0);
  });

  test('when the open app already raised the alert, the server does not notify again', async () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '08:00');
    const base = zonedDateTimeToUtc(date, '08:00', TEST_TIMEZONE)!.getTime();

    // The client fires its own alert and calls PUT /api/reminders/:id/trigger.
    dbService.updateReminder(user, reminder.id, { status: 'triggered' });
    const row = rows(user, reminder.id)[0];
    assert.equal(row.status, 'delivered');
    assert.equal(row.delivered_via, 'client');

    const worker = new NotificationWorker();
    assert.equal((await worker.tick(new Date(base + MINUTE))).delivered, 0);
    assert.equal(notificationScheduler.listUnacknowledged(user).length, 0);
  });

  test('a failed delivery is retried with backoff, then marked failed — and every attempt is logged', async () => {
    process.env.XENA_NOTIFICATION_MAX_ATTEMPTS = '3';
    resetAIConfig();
    try {
      const user = createUser();
      const date = addDays(today(), 10);
      const reminder = createReminder(user, date, '12:00', { notification_offsets_minutes: [30] });
      const base = zonedDateTimeToUtc(date, '12:00', TEST_TIMEZONE)!.getTime();
      const advance = pending(user, reminder.id).find(r => r.offset_minutes === 30)!;

      class FlakyWorker extends NotificationWorker {
        failures = 0;
        protected deliver(row: ScheduledNotification): string {
          if (row.id === advance.id) {
            this.failures++;
            throw new Error('push gateway unreachable');
          }
          return super.deliver(row);
        }
      }
      const worker = new FlakyWorker();

      let at = base - 30 * MINUTE + 1000;
      assert.equal((await worker.tick(new Date(at))).retried, 1);
      let row = rows(user, reminder.id).find(r => r.id === advance.id)!;
      assert.equal(row.status, 'pending');
      assert.equal(row.attempts, 1);
      assert.ok(row.next_attempt_at && new Date(row.next_attempt_at).getTime() > at, 'the retry is scheduled in the future');
      assert.match(row.last_error || '', /push gateway unreachable/);

      assert.equal((await worker.tick(new Date(at + 1000))).retried, 0, 'no retry before the backoff elapses');

      at = new Date(row.next_attempt_at!).getTime() + 1000;
      assert.equal((await worker.tick(new Date(at))).retried, 1);
      row = rows(user, reminder.id).find(r => r.id === advance.id)!;
      at = new Date(row.next_attempt_at!).getTime() + 1000;
      assert.equal((await worker.tick(new Date(at))).failed, 1);

      row = rows(user, reminder.id).find(r => r.id === advance.id)!;
      assert.equal(row.status, 'failed');
      assert.equal(row.attempts, 3);
      assert.equal(worker.failures, 3, 'attempts stop at the configured maximum');
      assert.deepEqual(deliveryLogs(advance.id).map(l => l.status), ['retry_scheduled', 'retry_scheduled', 'failed']);
      assert.equal(notificationScheduler.listUnacknowledged(user).length, 0, 'a failed notification is not shown as delivered');
    } finally {
      delete process.env.XENA_NOTIFICATION_MAX_ATTEMPTS;
      resetAIConfig();
    }
  });

  test('a notification that is hours late is recorded as missed, not delivered as a stale alert', async () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '07:00');
    const base = zonedDateTimeToUtc(date, '07:00', TEST_TIMEZONE)!.getTime();
    const worker = new NotificationWorker();

    const outcome = await worker.tick(new Date(base + 5 * 60 * MINUTE));
    assert.equal(outcome.missed, 1);
    assert.equal(rows(user, reminder.id)[0].status, 'missed');
    assert.equal(dbService.getReminders(user)[0].status, 'triggered', 'the overdue reminder is closed');
    assert.equal(notificationScheduler.listUnacknowledged(user).length, 0);
    assert.equal(deliveryLogs(rows(user, reminder.id)[0].id)[0].status, 'missed');
  });

  test('a recurring reminder schedules its next occurrence exactly once', async () => {
    const user = createUser();
    const date = addDays(today(), 10);
    const reminder = createReminder(user, date, '06:30', { repeat: 'daily', title: 'Morning revision' });
    const base = zonedDateTimeToUtc(date, '06:30', TEST_TIMEZONE)!.getTime();
    const worker = new NotificationWorker();

    await worker.tick(new Date(base + 20000));
    await worker.tick(new Date(base + 40000));
    notificationScheduler.reconcileAll(new Date(base + 60000));

    const reminders = dbService.getReminders(user).filter(r => r.title === 'Morning revision');
    assert.equal(reminders.length, 2, 'one fired occurrence and exactly one next occurrence');
    const next = reminders.find(r => r.id !== reminder.id)!;
    assert.equal(next.date, addDays(date, 1));
    assert.equal(next.time, '06:30');
    assert.equal(next.status, 'scheduled');
    assert.equal(pending(user, next.id).length, 1);
  });

  test('event notifications are delivered through the same worker', async () => {
    const user = createUser();
    const date = addDays(today(), 20);
    const event = dbService.createEvent(user, {
      title: 'Career fair', date, time: '10:00', location: 'Main hall', description: '', reminder_time: 'none', participants: []
    });
    const base = zonedDateTimeToUtc(date, '10:00', TEST_TIMEZONE)!.getTime();
    const worker = new NotificationWorker();

    assert.equal((await worker.tick(new Date(base - 4320 * MINUTE + 1000))).delivered, 1);
    const inbox = notificationScheduler.listUnacknowledged(user);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].source_type, 'event');
    assert.match(inbox[0].body, /Career fair/);
    assert.match(inbox[0].body, /Main hall/);
    assert.equal(pending(user, event.id).length, 2);
  });

  test('one user\'s inbox never contains another user\'s notifications', async () => {
    const alice = createUser('alice');
    const bob = createUser('bob');
    const date = addDays(today(), 10);
    createReminder(alice, date, '09:15', { title: 'Alice only' });
    const base = zonedDateTimeToUtc(date, '09:15', TEST_TIMEZONE)!.getTime();
    await new NotificationWorker().tick(new Date(base + 20000));

    const aliceInbox = notificationScheduler.listUnacknowledged(alice);
    assert.equal(aliceInbox.length, 1);
    assert.equal(notificationScheduler.listUnacknowledged(bob).length, 0);
    assert.equal(notificationScheduler.acknowledge(bob, aliceInbox.map(n => n.id)), 0, 'another user cannot acknowledge it');
    assert.equal(notificationScheduler.listUnacknowledged(alice).length, 1);
  });
});

describe('notifications created through conversation', () => {
  before(() => {
    attachNotificationScheduler();
  });

  test('"notify me an hour before and 30 minutes before" produces three notifications', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const turn = await h.say(user, 'Remind me to study CSC305 tomorrow at 6:30 PM, notify me 1 hour before and 30 minutes before.');
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const reminder = dbService.getReminders(user)[0];
    assert.equal(reminder.time, '18:30');
    assert.deepEqual(pending(user, reminder.id).map(r => r.offset_minutes), [60, 30, 0]);
    assert.match(turn.replyText, /1 hour before/);
    assert.match(turn.replyText, /30 minutes before/);
  });

  test('an event registered in conversation gets its advance and event-day notifications', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    const far = addDays(today(), 30);
    const turn = await h.say(user, `Register an event called Majestical Night on ${far} at 3 PM.`);
    assert.equal(turn.agentResults[0].outcome, 'completed');
    const event = dbService.getEvents(user)[0];
    assert.equal(event.title, 'Majestical Night');
    assert.equal(event.date, far);
    assert.equal(event.time, '15:00');
    assert.deepEqual(pending(user, event.id).map(r => r.offset_minutes), [4320, 1440, 0]);
    assert.equal(dbService.getReminders(user).length, 0);
  });

  test('moving a reminder in conversation reschedules its notifications', async () => {
    const h = createHarness({ models: 'none' });
    const user = createUser();
    await h.say(user, 'Remind me to study mathematics tomorrow at 6 PM.');
    const reminder = dbService.getReminders(user)[0];
    const before = pending(user, reminder.id)[0];
    await h.say(user, 'Move my reminder to 7 PM.');
    const after = pending(user, reminder.id);
    assert.equal(after.length, 1);
    assert.equal(new Date(after[0].fire_at).getTime() - new Date(before.fire_at).getTime(), 60 * MINUTE);
    assert.equal(rows(user, reminder.id).find(r => r.id === before.id)!.status, 'cancelled');
  });
});
