import crypto from 'crypto';
import { dbService } from '../server/db.js';
import { getAIConfig } from '../providers/modelConfig.js';
import { hashUserId } from '../observability/logStore.js';
import { notificationScheduler, ScheduledNotification } from '../services/NotificationScheduler.js';

/**
 * Notification delivery worker.
 *
 * Polls the persistent `scheduled_notifications` collection for rows that are due and
 * delivers each exactly once. Nothing is held in process memory between ticks: after a
 * crash or redeploy the next tick simply picks up whatever is due.
 *
 *   claim   -> row is leased (`delivering`) so no other tick can take it
 *   deliver -> in-app inbox + activity history (+ reminder marked as fired at offset 0)
 *   settle  -> `delivered`, or `pending` again with backoff, or `failed` after max attempts
 *
 * Every attempt is recorded in `notification_delivery_logs`.
 *
 * Delivery channel: the app has no push infrastructure today (no service worker, no FCM),
 * so notifications are delivered to a server-side inbox that the client reads
 * (GET /api/notifications/pending). `deliver()` is the single place to add a push channel.
 */

/** Head start given to an open client to raise its own rich alert for the reminder itself. */
const CLIENT_GRACE_MS = 15 * 1000;
const LEASE_MS = 60 * 1000;
const MAX_PER_TICK = 50;
const RECONCILE_EVERY_MS = 5 * 60 * 1000;
const MAX_DELIVERY_LOG_ROWS = 2000;

interface DeliveryLog {
  id: string;
  notification_id: string;
  user_ref: string;
  source_type: string;
  offset_minutes: number;
  attempt: number;
  status: 'delivered' | 'retry_scheduled' | 'failed' | 'missed';
  channel: string;
  error?: string;
  lateness_ms: number;
  at: string;
}

function backoffMs(attempt: number): number {
  return Math.min(15 * 60 * 1000, 15 * 1000 * Math.pow(2, Math.max(0, attempt - 1)));
}

function dueAt(row: ScheduledNotification): number {
  if (row.next_attempt_at) return new Date(row.next_attempt_at).getTime();
  const fireAt = new Date(row.fire_at).getTime();
  return row.source_type === 'reminder' && row.offset_minutes === 0 ? fireAt + CLIENT_GRACE_MS : fireAt;
}

export class NotificationWorker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastReconcile = 0;

  start(): void {
    if (this.timer) return;
    const intervalMs = getAIConfig().notifications.workerIntervalMs;
    console.log(`[NotificationWorker] started (interval ${intervalMs}ms)`);
    this.tick().catch(err => console.error('[NotificationWorker] tick failed:', err));
    this.timer = setInterval(() => {
      this.tick().catch(err => console.error('[NotificationWorker] tick failed:', err));
    }, intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One polling pass. Exposed for tests and for manual triggering. */
  async tick(now: Date = new Date()): Promise<{ delivered: number; retried: number; failed: number; missed: number }> {
    const outcome = { delivered: 0, retried: 0, failed: 0, missed: 0 };
    if (this.running) return outcome;
    this.running = true;
    try {
      if (now.getTime() - this.lastReconcile >= RECONCILE_EVERY_MS) {
        this.lastReconcile = now.getTime();
        notificationScheduler.reconcileAll(now);
      }

      for (const row of this.claimDue(now)) {
        const result = this.process(row, now);
        outcome[result]++;
      }
    } finally {
      this.running = false;
    }
    return outcome;
  }

  private claimDue(now: Date): ScheduledNotification[] {
    const nowMs = now.getTime();
    return dbService.transact(db => {
      const rows: ScheduledNotification[] = db.scheduled_notifications || [];
      const claimed: ScheduledNotification[] = [];
      for (const row of rows) {
        if (claimed.length >= MAX_PER_TICK) break;
        const leaseExpired = row.status === 'delivering' && (!row.lease_until || new Date(row.lease_until).getTime() <= nowMs);
        if (row.status !== 'pending' && !leaseExpired) continue;
        if (dueAt(row) > nowMs) continue;
        row.status = 'delivering';
        row.lease_until = new Date(nowMs + LEASE_MS).toISOString();
        row.attempts = (row.attempts || 0) + 1;
        claimed.push({ ...row });
      }
      return claimed;
    });
  }

  private process(row: ScheduledNotification, now: Date): 'delivered' | 'retried' | 'failed' | 'missed' {
    const config = getAIConfig().notifications;
    const latenessMs = now.getTime() - new Date(row.fire_at).getTime();

    // Far too late to be useful (e.g. the server was down overnight): record it as missed
    // rather than surprising the student with a stale alert.
    if (latenessMs > config.maxLatenessMinutes * 60 * 1000) {
      if (row.source_type === 'reminder' && row.offset_minutes === 0) {
        // Recently missed reminders are noted in the activity feed; long-dead ones (e.g. old
        // records picked up the first time this engine runs) are closed quietly.
        this.markReminderFired(row, latenessMs <= 24 * 60 * 60 * 1000 ? 'note_missed' : 'quiet');
      }
      this.settle(row.id, { status: 'missed', delivered_via: 'none', lease_until: undefined });
      this.log(row, 'missed', 'none', latenessMs);
      return 'missed';
    }

    try {
      const channel = this.deliver(row);
      this.settle(row.id, {
        status: 'delivered',
        delivered_via: channel,
        delivered_at: now.toISOString(),
        lease_until: undefined,
        last_error: undefined,
        // Nothing for the client to show when the open app already raised the alert itself.
        ...(channel === 'client' ? { acknowledged_at: now.toISOString() } : {})
      });
      this.log(row, 'delivered', channel, latenessMs);
      return 'delivered';
    } catch (err: any) {
      const message = String(err?.message || err).slice(0, 300);
      if (row.attempts >= config.maxAttempts) {
        this.settle(row.id, { status: 'failed', last_error: message, lease_until: undefined });
        this.log(row, 'failed', 'in_app', latenessMs, message);
        return 'failed';
      }
      this.settle(row.id, {
        status: 'pending',
        last_error: message,
        lease_until: undefined,
        next_attempt_at: new Date(now.getTime() + backoffMs(row.attempts)).toISOString()
      });
      this.log(row, 'retry_scheduled', 'in_app', latenessMs, message);
      return 'retried';
    }
  }

  /**
   * Delivers one notification. Throws on failure so the caller schedules a retry.
   * Returns the channel that reached the student.
   */
  protected deliver(row: ScheduledNotification): string {
    if (row.source_type === 'reminder') {
      const reminder = (dbService.getDb().reminders || []).find(r => r.id === row.source_id && r.user_id === row.user_id);
      if (!reminder) throw new Error('reminder no longer exists');

      if (row.offset_minutes === 0) {
        // The student's open app normally raises the full-screen alert and marks the
        // reminder as fired during the grace period. If it did, there is nothing to add.
        if (reminder.status === 'triggered') return 'client';
        this.markReminderFired(row, 'fired');
      }
    } else {
      const event = (dbService.getDb().events || []).find(e => e.id === row.source_id && e.user_id === row.user_id);
      if (!event) throw new Error('event no longer exists');
    }

    dbService.createNotification(row.user_id, row.title, row.body);
    dbService.createNotificationHistory(row.user_id, {
      type: row.source_type === 'reminder' ? 'REMINDER' : 'EVENT',
      title: row.title,
      description: row.body,
      source_id: row.source_id,
      status: 'completed',
      metadata: { kind: 'scheduled_notification', offset_minutes: row.offset_minutes, notification_id: row.id }
    });
    return 'in_app';
  }

  private markReminderFired(row: ScheduledNotification, mode: 'fired' | 'note_missed' | 'quiet'): void {
    const updated = dbService.updateReminder(row.user_id, row.source_id, { status: 'triggered' });
    if (updated && mode === 'note_missed') {
      dbService.createNotificationHistory(row.user_id, {
        type: 'REMINDER',
        title: `Missed reminder: "${updated.title}"`,
        description: `This reminder was due at ${updated.time} on ${updated.date} while Xena was offline.`,
        source_id: updated.id,
        status: 'completed',
        metadata: { kind: 'missed_reminder' }
      });
    }
  }

  private settle(id: string, patch: Partial<ScheduledNotification>): void {
    dbService.transact(db => {
      const row = ((db.scheduled_notifications || []) as ScheduledNotification[]).find(r => r.id === id);
      if (!row) return;
      // A record deleted mid-delivery cancels its rows; never resurrect those.
      if (row.status === 'cancelled') return;
      Object.assign(row, patch);
    });
  }

  private log(row: ScheduledNotification, status: DeliveryLog['status'], channel: string, latenessMs: number, error?: string): void {
    const entry: DeliveryLog = {
      id: `ndl-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      notification_id: row.id,
      user_ref: hashUserId(row.user_id),
      source_type: row.source_type,
      offset_minutes: row.offset_minutes,
      attempt: row.attempts,
      status,
      channel,
      error,
      lateness_ms: latenessMs,
      at: new Date().toISOString()
    };
    dbService.transact(db => {
      if (!db.notification_delivery_logs) db.notification_delivery_logs = [];
      db.notification_delivery_logs.push(entry);
      if (db.notification_delivery_logs.length > MAX_DELIVERY_LOG_ROWS) {
        db.notification_delivery_logs.splice(0, db.notification_delivery_logs.length - MAX_DELIVERY_LOG_ROWS);
      }
    });
  }
}

export const notificationWorker = new NotificationWorker();
