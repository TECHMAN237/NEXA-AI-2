import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import {
  User, Profile, Reminder, Task, Plan, Exam, 
  StudySession, Event, Memory, MemoryVaultItem, Message, Conversation, Notification,
  StudyTrackingData, StudySubject
} from '../types/index.js';
import { generateSubjectStudyPlan } from '../utils/studyPlanGenerator.js';

// XENA_DATA_DIR lets deployments (and the test suite) point the store at a dedicated
// directory. Default behaviour is unchanged: <cwd>/data/db.json.
export const DATA_DIR = process.env.XENA_DATA_DIR && process.env.XENA_DATA_DIR.trim()
  ? path.resolve(process.env.XENA_DATA_DIR.trim())
  : path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

export interface Schema {
  users: User[];
  profiles: Profile[];
  conversations: Conversation[];
  messages: Message[];
  reminders: Reminder[];
  tasks: Task[];
  plans: Plan[];
  exams: Exam[];
  study_sessions: StudySession[];
  events: Event[];
  memories: Memory[];
  memory_vault: MemoryVaultItem[];
  notifications: Notification[];
  notification_history: any[];
  smart_actions: any[];
  study_tracking: StudyTrackingData[];
  // --- Xena Intelligent Orchestration Engine (additive collections) ---
  conversation_states?: any[];
  conversation_summaries?: any[];
  scheduled_notifications?: any[];
  notification_delivery_logs?: any[];
  user_sessions?: any[];
}

const DEFAULT_DB: Schema = {
  users: [
    {
      id: 'user-1',
      email: 'steevezali@gmail.com',
      full_name: 'Alex T.',
      created_at: '2025-05-01T08:00:00Z'
    }
  ],
  profiles: [
    {
      id: 'profile-1',
      user_id: 'user-1',
      email: 'steevezali@gmail.com',
      full_name: 'Alex T.',
      avatar_url: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
      premium: true,
      language: 'English',
      theme: 'Dark',
      notifications_enabled: true,
      connected_apps: ['Google Calendar', 'Spotify', 'Notion'],
      academic_level: 'Undergraduate Senior',
      institution: 'Massachusetts Institute of Technology (MIT)',
      field_of_study: 'Computer Science & Software Engineering',
      bio: 'Focused on AI systems, constraint optimization, and high-performance engineering.',
      timezone: 'UTC-7',
      created_at: '2025-05-01T08:00:00Z'
    }
  ],
  conversations: [
    {
      id: 'conv-1',
      user_id: 'user-1',
      title: 'Study planning & reminders help',
      created_at: '2025-05-18T10:00:00Z',
      updated_at: '2025-05-20T09:30:00Z'
    }
  ],
  messages: [
    {
      id: 'msg-1',
      conversation_id: 'conv-1',
      sender: 'user',
      text: 'Remind me to study tomorrow.',
      created_at: '2025-05-20T09:28:00Z',
      type: 'text'
    },
    {
      id: 'msg-2',
      conversation_id: 'conv-1',
      sender: 'assistant',
      text: "I've added a study reminder for tomorrow (May 21, 2025) at 18:00. I also scheduled 'Study Computer Architecture' in your timeline.",
      created_at: '2025-05-20T09:29:00Z',
      type: 'text'
    }
  ],
  reminders: [
    {
      id: 'rem-1',
      user_id: 'user-1',
      title: 'Buy groceries',
      date: '2025-05-21',
      time: '10:00',
      repeat: 'none',
      priority: 'high',
      voice_notification: true,
      active: true,
      created_at: '2025-05-20T08:00:00Z'
    },
    {
      id: 'rem-2',
      user_id: 'user-1',
      title: 'Project submission',
      date: '2025-05-22',
      time: '23:59',
      repeat: 'none',
      priority: 'medium',
      voice_notification: true,
      active: true,
      created_at: '2025-05-20T08:00:00Z'
    },
    {
      id: 'rem-3',
      user_id: 'user-1',
      title: 'Call Mom',
      date: '2025-05-23',
      time: '18:00',
      repeat: 'weekly',
      priority: 'low',
      voice_notification: false,
      active: true,
      created_at: '2025-05-19T08:00:00Z'
    },
    {
      id: 'rem-4',
      user_id: 'user-1',
      title: 'Doctor Appointment',
      date: '2025-05-24',
      time: '09:00',
      repeat: 'none',
      priority: 'high',
      voice_notification: true,
      active: true,
      created_at: '2025-05-18T08:00:00Z'
    },
    {
      id: 'rem-5',
      user_id: 'user-1',
      title: 'Pay Electricity Bill',
      date: '2025-05-25',
      time: '20:00',
      repeat: 'monthly',
      priority: 'medium',
      voice_notification: false,
      active: true,
      created_at: '2025-05-15T08:00:00Z'
    }
  ],
  tasks: [
    {
      id: 'task-1',
      user_id: 'user-1',
      title: 'Study Computer Architecture',
      date: '2025-05-21',
      time: '08:00',
      duration_hours: 2,
      priority: 'high',
      status: 'pending',
      created_at: '2025-05-20T08:00:00Z'
    },
    {
      id: 'task-2',
      user_id: 'user-1',
      title: 'Project Work',
      date: '2025-05-21',
      time: '10:30',
      duration_hours: 2,
      priority: 'medium',
      status: 'pending',
      created_at: '2025-05-20T08:00:00Z'
    }
  ],
  plans: [
    {
      id: 'plan-1',
      user_id: 'user-1',
      date: '2025-05-21',
      timeline: [
        { id: 'time-1', time: '08:00 - 10:00', title: 'Study Computer Architecture', duration: '2h', color: 'blue' },
        { id: 'time-2', time: '10:30 - 12:30', title: 'Project Work', duration: '2h', color: 'purple' },
        { id: 'time-3', time: '12:30 - 13:30', title: 'Lunch Break', duration: '1h', color: 'slate' },
        { id: 'time-4', time: '14:00 - 16:00', title: 'Data Structures', duration: '2h', color: 'teal' },
        { id: 'time-5', time: '17:00 - 18:00', title: 'Gym', duration: '1h', color: 'green' },
        { id: 'time-6', time: '20:00 - 21:30', title: 'Review & Notes', duration: '1.5h', color: 'orange' }
      ],
      suggestions: 'You have 2 free hours tomorrow morning. Perfect time for deep study.',
      created_at: '2025-05-20T09:30:00Z'
    }
  ],
  exams: [
    {
      id: 'exam-1',
      user_id: 'user-1',
      course: 'Computer Architecture',
      exam_date: '2025-08-20',
      difficulty: 'high',
      study_hours_per_day: 3,
      preferred_study_time: '20:00 - 23:00',
      available_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
      remaining_chapters: 8,
      progress: 35,
      created_at: '2025-05-01T08:00:00Z'
    }
  ],
  study_sessions: [
    {
      id: 'session-1',
      user_id: 'user-1',
      exam_id: 'exam-1',
      title: 'Memory Hierarchy Revision',
      date: '2025-05-21',
      time: '20:00',
      duration_minutes: 180,
      status: 'scheduled',
      created_at: '2025-05-20T09:30:00Z'
    }
  ],
  events: [
    {
      id: 'event-1',
      user_id: 'user-1',
      title: 'Team Meeting',
      date: '2025-05-22',
      time: '15:00',
      location: 'Tech Hub, Buea',
      description: 'Discuss project progress and next steps.',
      reminder_time: '30 minutes before',
      participants: ['Sarah', 'Michael', 'Kevin', 'Alex'],
      created_at: '2025-05-18T12:00:00Z'
    }
  ],
  memories: [
    {
      id: 'mem-1',
      user_id: 'user-1',
      text: 'I usually study at night.',
      category: 'Preference',
      created_at: '2025-05-10T14:30:00Z'
    },
    {
      id: 'mem-2',
      user_id: 'user-1',
      text: 'My Computer Architecture exam is August 20.',
      category: 'Milestone',
      created_at: '2025-05-08T11:15:00Z'
    },
    {
      id: 'mem-3',
      user_id: 'user-1',
      text: 'I prefer Spotify while studying.',
      category: 'Preference',
      created_at: '2025-05-05T09:00:00Z'
    },
    {
      id: 'mem-4',
      user_id: 'user-1',
      text: 'I like silent reminders during meetings.',
      category: 'Setting',
      created_at: '2025-04-29T16:20:00Z'
    },
    {
      id: 'mem-5',
      user_id: 'user-1',
      text: 'I go to church every Sunday morning.',
      category: 'Schedule',
      created_at: '2025-04-20T10:00:00Z'
    }
  ],
  memory_vault: [
    {
      id: 'vault-1',
      user_id: 'user-1',
      title: 'Passport Location',
      content: 'My passport is inside the blue drawer in the study desk.',
      category: 'Location',
      tags: ['important', 'documents'],
      created_at: '2026-07-25T10:00:00Z'
    },
    {
      id: 'vault-2',
      user_id: 'user-1',
      title: 'Parking Spot Level',
      content: 'I parked at level B2, spot #44.',
      category: 'Location',
      tags: ['car', 'parking'],
      created_at: '2026-07-28T14:15:00Z'
    },
    {
      id: 'vault-3',
      user_id: 'user-1',
      title: 'Supervisor Preferences',
      content: 'My supervisor Dr. Vance prefers afternoon meetings after 2 PM.',
      category: 'Work',
      tags: ['university', 'meeting'],
      created_at: '2026-07-29T11:00:00Z'
    }
  ],
  notifications: [
    {
      id: 'notif-1',
      user_id: 'user-1',
      title: 'Upcoming Exam Prep',
      text: 'Your Computer Architecture exam is in 3 months. Keep up the revision!',
      date: '2025-05-20T09:00:00Z',
      read: false,
      created_at: '2025-05-20T09:00:00Z'
    }
  ],
  notification_history: [
    {
      id: 'act-1',
      user_id: 'user-1',
      type: 'REMINDER',
      title: 'Study CSC301',
      description: 'Xena AI reminded you to start your study session.',
      status: 'completed',
      created_at: '2026-07-14T18:00:00-07:00',
      metadata: {}
    },
    {
      id: 'act-2',
      user_id: 'user-1',
      type: 'STUDY',
      title: 'Computer Architecture Revision',
      description: 'Xena AI created a revision reminder because your exam is in 14 days.',
      status: 'completed',
      created_at: '2026-07-14T14:30:00-07:00',
      metadata: { countdown_days: 14, progress: 35, action_label: 'Revise Chapters 1-3' }
    },
    {
      id: 'act-3',
      user_id: 'user-1',
      type: 'EVENT',
      title: 'Tech Conference',
      description: 'Xena AI reminded you 30 minutes before your event.',
      status: 'completed',
      created_at: '2026-07-14T15:00:00-07:00',
      metadata: { location: 'Tech Hub, Buea', action_label: 'View Location' }
    },
    {
      id: 'act-4',
      user_id: 'user-1',
      type: 'AI_ACTION',
      title: 'Xena AI opened your study document',
      description: 'Action executed: OPEN_DOCUMENT',
      status: 'completed',
      created_at: '2026-07-14T20:00:00-07:00',
      metadata: { action_type: 'OPEN_DOCUMENT', document_name: 'CSC301 Notes PDF' }
    },
    {
      id: 'act-5',
      user_id: 'user-1',
      type: 'PLANNING',
      title: 'Review & Notes Schedule Block',
      description: 'Xena AI marked planning block as finished on schedule.',
      status: 'completed',
      created_at: '2026-07-14T17:00:00-07:00',
      metadata: { time_slot: '17:00 - 18:00' }
    }
  ],
  smart_actions: [],
  study_tracking: []
};

function generateUniqueId(prefix: string): string {
  const rand = Math.random().toString(36).substring(2, 8);
  const time = Date.now();
  return `${prefix}-${time}-${rand}`;
}

// Ensure data folder and file exists
function sanitizeCollection(items: any[], prefix: string): boolean {
  if (!Array.isArray(items)) return false;
  const seen = new Set<string>();
  let modified = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item) continue;
    if (!item.id || seen.has(item.id)) {
      item.id = generateUniqueId(prefix);
      modified = true;
    }
    seen.add(item.id);
  }
  return modified;
}

function initDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2));
  } else {
    // Merge potential schema updates and deduplicate IDs
    try {
      const current = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      const updated = { ...DEFAULT_DB, ...current };
      let changed = false;
      changed = sanitizeCollection(updated.messages, 'msg') || changed;
      changed = sanitizeCollection(updated.notification_history, 'act') || changed;
      changed = sanitizeCollection(updated.reminders, 'rem') || changed;
      changed = sanitizeCollection(updated.tasks, 'task') || changed;
      changed = sanitizeCollection(updated.plans, 'plan') || changed;
      changed = sanitizeCollection(updated.exams, 'exam') || changed;
      changed = sanitizeCollection(updated.events, 'event') || changed;
      changed = sanitizeCollection(updated.memories, 'mem') || changed;
      changed = sanitizeCollection(updated.memory_vault, 'vault') || changed;
      changed = sanitizeCollection(updated.notifications, 'notif') || changed;
      fs.writeFileSync(DB_FILE, JSON.stringify(updated, null, 2));
    } catch (e) {
      fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2));
    }
  }
}

initDb();

/**
 * Parsed copy of db.json, reused for as long as the file on disk is unchanged.
 *
 * One chat turn reads the store dozens of times; previously each read hit the disk, parsed
 * the whole file and re-checked every id. Now only the first read after a change does.
 * Callers still receive their own deep copy, exactly as before, so nothing a caller does
 * to the object it gets back can leak into another read. Any write (ours, or an external
 * edit, detected through the file's mtime and size) invalidates the cache.
 */
let readCache: { mtimeMs: number; size: number; data: Schema } | null = null;

/**
 * Write batching (see `dbService.batch`). While a batch is open, writes stay in memory and
 * reads see them; the file is written once, when the outermost batch closes. A batch is a
 * synchronous section, so no other request can run inside it.
 */
let batchDepth = 0;
let batchDb: Schema | null = null;

function readDb(): Schema {
  if (batchDepth > 0 && batchDb) return structuredClone(batchDb);
  try {
    const stat = fs.statSync(DB_FILE);
    if (readCache && readCache.mtimeMs === stat.mtimeMs && readCache.size === stat.size) {
      return structuredClone(readCache.data);
    }
    const raw = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    let changed = false;
    changed = sanitizeCollection(parsed.messages, 'msg') || changed;
    changed = sanitizeCollection(parsed.notification_history, 'act') || changed;
    changed = sanitizeCollection(parsed.reminders, 'rem') || changed;
    changed = sanitizeCollection(parsed.tasks, 'task') || changed;
    changed = sanitizeCollection(parsed.plans, 'plan') || changed;
    changed = sanitizeCollection(parsed.exams, 'exam') || changed;
    changed = sanitizeCollection(parsed.events, 'event') || changed;
    changed = sanitizeCollection(parsed.memories, 'mem') || changed;
    changed = sanitizeCollection(parsed.memory_vault, 'vault') || changed;
    changed = sanitizeCollection(parsed.notifications, 'notif') || changed;
    if (changed) {
      fs.writeFileSync(DB_FILE, JSON.stringify(parsed, null, 2));
    }
    const current = changed ? fs.statSync(DB_FILE) : stat;
    readCache = { mtimeMs: current.mtimeMs, size: current.size, data: parsed };
    return structuredClone(parsed);
  } catch (e) {
    return DEFAULT_DB;
  }
}

function writeDb(db: Schema) {
  if (batchDepth > 0) {
    // The caller may keep using (and changing) the object it passed in: keep our own copy.
    batchDb = structuredClone(db);
    return;
  }
  persistDb(db);
}

function persistDb(db: Schema) {
  readCache = null;
  // Write-then-rename so a crash mid-write can never leave a truncated db.json behind.
  const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2));
    fs.renameSync(tmpFile, DB_FILE);
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch { /* noop */ }
    // Fall back to the original direct write (e.g. filesystems that refuse rename-over).
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  }
}

/**
 * Change notifications for schedulable records. Emitted AFTER the write has been persisted,
 * from every code path that touches a reminder or event (REST controllers, the orchestration
 * tools and the legacy action engine alike), so the notification scheduler can never miss one.
 *
 *   'reminder:changed' (userId, reminder)      'reminder:deleted' (userId, reminderId)
 *   'event:changed'    (userId, event)         'event:deleted'    (userId, eventId)
 */
export const dbEvents = new EventEmitter();

function emitChange(event: string, ...args: unknown[]): void {
  try {
    dbEvents.emit(event, ...args);
  } catch (err) {
    console.error(`[DB_EVENTS] listener for ${event} failed:`, err);
  }
}

export const dbService = {
  // Base Getter
  getDb: readDb,
  writeDb: writeDb,

  /**
   * Read-modify-write helper for the orchestration layer. The callback receives the full
   * store, mutates it, and the result is persisted in a single write.
   */
  transact: <T>(fn: (db: Schema) => T): T => {
    const db = readDb();
    const result = fn(db);
    writeDb(db);
    return result;
  },

  /**
   * Runs a SYNCHRONOUS section in which every write is held in memory and the store is
   * written to disk once, when the section ends. Reads inside the section see its writes.
   *
   * Each write rewrites the whole JSON file, so an operation that touches three collections
   * (the record, its notification schedule, the activity log) used to cost three file
   * writes; it now costs one. Durability is unchanged: when `batch` returns, everything is
   * on disk. If `fn` throws, what it wrote before throwing is still persisted — exactly
   * what happened when each write went to disk on its own.
   *
   * If `fn` returns a Promise, only its synchronous beginning is batched; whatever it
   * writes after its first `await` goes to disk directly.
   */
  batch: <T>(fn: () => T): T => {
    batchDepth++;
    try {
      return fn();
    } finally {
      batchDepth--;
      if (batchDepth === 0 && batchDb) {
        const pending = batchDb;
        batchDb = null;
        persistDb(pending);
      }
    }
  },

  getMessagesForUser: (userId: string, conversationId: string): Message[] => {
    const db = readDb();
    const owned = db.conversations.some(c => c.id === conversationId && c.user_id === userId);
    if (!owned) return [];
    return db.messages.filter(m => m.conversation_id === conversationId);
  },

  // User & Auth
  getUserByEmail: (email: string): User | undefined => {
    const db = readDb();
    return db.users.find(u => u.email.toLowerCase() === email.toLowerCase());
  },

  getUserById: (id: string): User | undefined => {
    const db = readDb();
    return db.users.find(u => u.id === id);
  },

  createUser: (email: string, full_name: string): User => {
    const db = readDb();
    const existing = db.users.find(u => u.email.toLowerCase() === email.toLowerCase());
    if (existing) return existing;

    const newUser: User = {
      id: generateUniqueId('user'),
      email,
      full_name,
      created_at: new Date().toISOString()
    };

    db.users.push(newUser);

    // Create profile
    const newProfile: Profile = {
      id: generateUniqueId('profile'),
      user_id: newUser.id,
      email: newUser.email,
      full_name: newUser.full_name,
      premium: true,
      language: 'English',
      theme: 'Dark',
      notifications_enabled: true,
      connected_apps: ['Google Calendar'],
      created_at: new Date().toISOString()
    };
    db.profiles.push(newProfile);

    writeDb(db);
    return newUser;
  },

  getProfile: (userId: string): Profile => {
    const db = readDb();
    let profile = db.profiles.find(p => p.user_id === userId);
    if (!profile) {
      profile = {
        id: generateUniqueId('profile'),
        user_id: userId,
        email: 'steevezali@gmail.com',
        full_name: 'Alex T.',
        avatar_url: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
        premium: true,
        language: 'English',
        theme: 'Dark',
        notifications_enabled: true,
        connected_apps: ['Google Calendar', 'Spotify', 'Notion'],
        created_at: new Date().toISOString()
      };
      db.profiles.push(profile);
      writeDb(db);
    }
    return profile;
  },

  updateProfile: (userId: string, updates: Partial<Profile>): Profile => {
    const db = readDb();
    let idx = db.profiles.findIndex(p => p.user_id === userId);
    if (idx === -1) {
      const newProfile: Profile = {
        id: generateUniqueId('profile'),
        user_id: userId,
        email: 'steevezali@gmail.com',
        full_name: 'Alex T.',
        avatar_url: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?auto=format&fit=crop&w=150&q=80',
        premium: true,
        language: 'English',
        theme: 'Dark',
        notifications_enabled: true,
        connected_apps: ['Google Calendar', 'Spotify', 'Notion'],
        created_at: new Date().toISOString(),
        ...updates
      };
      db.profiles.push(newProfile);
      writeDb(db);
      return newProfile;
    }

    db.profiles[idx] = { ...db.profiles[idx], ...updates };
    writeDb(db);
    return db.profiles[idx];
  },

  // Reminders
  getReminders: (userId: string): Reminder[] => {
    const db = readDb();
    return db.reminders
      .filter(r => r.user_id === userId)
      .sort((a, b) => {
        const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
        const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
        if (timeA !== timeB) return timeB - timeA;
        const idA = parseInt((a.id || '').replace(/\D/g, ''), 10) || 0;
        const idB = parseInt((b.id || '').replace(/\D/g, ''), 10) || 0;
        return idB - idA;
      });
  },

  createReminder: (userId: string, r: Omit<Reminder, 'id' | 'user_id' | 'created_at'>): Reminder => {
    const db = readDb();
    const newReminder: Reminder = {
      ...r,
      id: generateUniqueId('rem'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.reminders.push(newReminder);
    writeDb(db);
    emitChange('reminder:changed', userId, newReminder);
    return newReminder;
  },

  updateReminder: (userId: string, id: string, updates: Partial<Reminder>): Reminder | undefined => {
    const db = readDb();
    const idx = db.reminders.findIndex(r => r.id === id && r.user_id === userId);
    if (idx === -1) return undefined;

    const previous = db.reminders[idx];
    const merged: Reminder = { ...previous, ...updates };
    // `scheduled_at` is an absolute instant derived from date + time. When a caller moves
    // the date or time without supplying a fresh instant (e.g. the snooze button, which
    // re-sends the whole record), the stale instant must not win over the new wall clock.
    const movedWallClock =
      (updates.date !== undefined && updates.date !== previous.date) ||
      (updates.time !== undefined && updates.time !== previous.time);
    const suppliedFreshInstant = updates.scheduled_at !== undefined && updates.scheduled_at !== previous.scheduled_at;
    if (movedWallClock && !suppliedFreshInstant) {
      delete merged.scheduled_at;
    }

    db.reminders[idx] = merged;
    writeDb(db);
    emitChange('reminder:changed', userId, db.reminders[idx]);
    return db.reminders[idx];
  },

  deleteReminder: (userId: string, id: string): boolean => {
    const db = readDb();
    const initialLen = db.reminders.length;
    db.reminders = db.reminders.filter(r => !(r.id === id && r.user_id === userId));
    if (db.reminders.length !== initialLen) {
      writeDb(db);
      emitChange('reminder:deleted', userId, id);
      return true;
    }
    return false;
  },

  // Tasks
  getTasks: (userId: string): Task[] => {
    const db = readDb();
    return db.tasks.filter(t => t.user_id === userId);
  },

  createTask: (userId: string, t: Omit<Task, 'id' | 'user_id' | 'created_at'>): Task => {
    const db = readDb();
    const newTask: Task = {
      ...t,
      id: generateUniqueId('task'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.tasks.push(newTask);
    writeDb(db);
    return newTask;
  },

  updateTask: (userId: string, id: string, updates: Partial<Task>): Task | undefined => {
    const db = readDb();
    const idx = db.tasks.findIndex(t => t.id === id && t.user_id === userId);
    if (idx === -1) return undefined;

    db.tasks[idx] = { ...db.tasks[idx], ...updates };
    writeDb(db);
    return db.tasks[idx];
  },

  deleteTask: (userId: string, id: string): boolean => {
    const db = readDb();
    const initialLen = db.tasks.length;
    db.tasks = db.tasks.filter(t => !(t.id === id && t.user_id === userId));
    if (db.tasks.length !== initialLen) {
      writeDb(db);
      return true;
    }
    return false;
  },

  // Plans
  getPlans: (userId: string): Plan[] => {
    const db = readDb();
    return (db.plans || [])
      .filter(p => p.user_id === userId)
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
  },

  createPlan: (userId: string, p: Omit<Plan, 'id' | 'user_id' | 'created_at'>): Plan => {
    const db = readDb();
    const newPlan: Plan = {
      ...p,
      id: generateUniqueId('plan'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.plans.push(newPlan);
    writeDb(db);
    return newPlan;
  },

  // Exams
  getExams: (userId: string): Exam[] => {
    const db = readDb();
    return db.exams.filter(e => e.user_id === userId);
  },

  createExam: (userId: string, ex: Omit<Exam, 'id' | 'user_id' | 'created_at'>): Exam => {
    const db = readDb();
    const newExam: Exam = {
      ...ex,
      id: generateUniqueId('exam'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.exams.push(newExam);
    writeDb(db);
    return newExam;
  },

  updateExam: (userId: string, id: string, updates: Partial<Exam>): Exam | undefined => {
    const db = readDb();
    const idx = db.exams.findIndex(e => e.id === id && e.user_id === userId);
    if (idx === -1) return undefined;

    db.exams[idx] = { ...db.exams[idx], ...updates };
    writeDb(db);
    return db.exams[idx];
  },

  deleteExam: (userId: string, id: string): boolean => {
    const db = readDb();
    const initialLen = db.exams.length;
    db.exams = db.exams.filter(e => !(e.id === id && e.user_id === userId));
    db.study_sessions = db.study_sessions.filter(s => s.exam_id !== id);
    if (db.exams.length !== initialLen) {
      writeDb(db);
      return true;
    }
    return false;
  },

  // Study Tracking MVP Data Model
  getStudyTracking: (userId: string): StudyTrackingData => {
    const db = readDb();
    if (!db.study_tracking) db.study_tracking = [];
    let record = db.study_tracking.find(st => st.user_id === userId);
    if (!record) {
      record = {
        id: `study-tracking-${userId}`,
        user_id: userId,
        normal_exam_date: '',
        continuous_assessment_date: '',
        subjects: [],
        hours_per_day: 2,
        preferred_start_time: '20:00',
        preferred_end_time: '22:00',
        available_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        study_plan: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
      db.study_tracking.push(record);
      writeDb(db);
    }
    return record;
  },

  saveStudyTracking: (userId: string, updates: Partial<StudyTrackingData>): StudyTrackingData => {
    const db = readDb();
    if (!db.study_tracking) db.study_tracking = [];
    let existing = db.study_tracking.find(st => st.user_id === userId);
    if (!existing) {
      existing = {
        id: `study-tracking-${userId}`,
        user_id: userId,
        normal_exam_date: '',
        continuous_assessment_date: '',
        subjects: [],
        hours_per_day: 2,
        preferred_start_time: '20:00',
        preferred_end_time: '22:00',
        available_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        study_plan: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };
    }

    const updated: StudyTrackingData = {
      ...existing,
      ...updates,
      updated_at: new Date().toISOString()
    };

    if (updated.subjects && updated.subjects.length > 0 && updated.available_days && updated.available_days.length > 0) {
      updated.study_plan = generateSubjectStudyPlan(
        updated.subjects,
        updated.hours_per_day || 2,
        updated.preferred_start_time || '20:00',
        updated.preferred_end_time || '22:00',
        updated.available_days
      );
    }

    // Synchronize subjects and timetable into db.exams so My Items -> Study tab reflects them immediately
    if (updated.subjects && updated.subjects.length > 0) {
      const targetExamDate = updated.normal_exam_date || updated.continuous_assessment_date || '2026-12-15';
      const prefTimeStr = `${updated.preferred_start_time || '20:00'} - ${updated.preferred_end_time || '22:00'}`;
      for (const subj of updated.subjects) {
        const diffLower = (subj.difficulty || 'Medium').toLowerCase() as 'low' | 'medium' | 'high';
        const mappedDiff: 'low' | 'medium' | 'high' =
          subj.difficulty === 'Hard' ? 'high' : subj.difficulty === 'Easy' ? 'low' : (diffLower === 'high' || diffLower === 'low' ? diffLower : 'medium');
        const existingExamIdx = db.exams.findIndex(
          e => e.user_id === userId && e.course.toLowerCase() === subj.name.toLowerCase()
        );
        if (existingExamIdx >= 0) {
          db.exams[existingExamIdx] = {
            ...db.exams[existingExamIdx],
            course: subj.name,
            exam_date: updated.normal_exam_date || db.exams[existingExamIdx].exam_date || targetExamDate,
            difficulty: mappedDiff,
            study_hours_per_day: updated.hours_per_day || 2,
            preferred_study_time: prefTimeStr,
            available_days: updated.available_days || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
            progress: typeof subj.level === 'number' ? subj.level : db.exams[existingExamIdx].progress,
            study_plan: updated.study_plan
          };
        } else {
          db.exams.push({
            id: generateUniqueId('exam'),
            user_id: userId,
            course: subj.name,
            exam_date: targetExamDate,
            difficulty: mappedDiff,
            study_hours_per_day: updated.hours_per_day || 2,
            preferred_study_time: prefTimeStr,
            available_days: updated.available_days || ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
            remaining_chapters: 5,
            progress: typeof subj.level === 'number' ? subj.level : 50,
            auto_reminders: true,
            study_plan: updated.study_plan,
            created_at: new Date().toISOString()
          });
        }
      }
    }

    const idx = db.study_tracking.findIndex(st => st.user_id === userId);
    if (idx >= 0) {
      db.study_tracking[idx] = updated;
    } else {
      db.study_tracking.push(updated);
    }
    writeDb(db);
    return updated;
  },

  // Study Sessions
  getStudySessions: (userId: string): StudySession[] => {
    const db = readDb();
    return db.study_sessions.filter(s => s.user_id === userId);
  },

  createStudySession: (userId: string, s: Omit<StudySession, 'id' | 'user_id' | 'created_at'>): StudySession => {
    const db = readDb();
    const newSession: StudySession = {
      ...s,
      id: generateUniqueId('session'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.study_sessions.push(newSession);
    writeDb(db);
    return newSession;
  },

  // Events
  getEvents: (userId: string): Event[] => {
    const db = readDb();
    return db.events.filter(e => e.user_id === userId);
  },

  createEvent: (userId: string, ev: Omit<Event, 'id' | 'user_id' | 'created_at'>): Event => {
    const db = readDb();
    const newEvent: Event = {
      ...ev,
      id: generateUniqueId('event'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.events.push(newEvent);
    writeDb(db);
    emitChange('event:changed', userId, newEvent);
    return newEvent;
  },

  updateEvent: (userId: string, id: string, updates: Partial<Event>): Event | undefined => {
    const db = readDb();
    const idx = db.events.findIndex(e => e.id === id && e.user_id === userId);
    if (idx === -1) return undefined;

    db.events[idx] = { ...db.events[idx], ...updates };
    writeDb(db);
    emitChange('event:changed', userId, db.events[idx]);
    return db.events[idx];
  },

  deleteEvent: (userId: string, id: string): boolean => {
    const db = readDb();
    const initialLen = db.events.length;
    db.events = db.events.filter(e => !(e.id === id && e.user_id === userId));
    if (db.events.length !== initialLen) {
      writeDb(db);
      emitChange('event:deleted', userId, id);
      return true;
    }
    return false;
  },

  // Memories
  getMemories: (userId: string): Memory[] => {
    const db = readDb();
    return db.memories.filter(m => m.user_id === userId);
  },

  createMemory: (userId: string, m: Omit<Memory, 'id' | 'user_id' | 'created_at'>): Memory => {
    const db = readDb();
    const newMemory: Memory = {
      ...m,
      id: generateUniqueId('mem'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.memories.push(newMemory);
    writeDb(db);
    return newMemory;
  },

  updateMemory: (userId: string, id: string, updates: Partial<Memory>): Memory | undefined => {
    const db = readDb();
    const idx = db.memories.findIndex(m => m.id === id && m.user_id === userId);
    if (idx === -1) return undefined;

    db.memories[idx] = { ...db.memories[idx], ...updates };
    writeDb(db);
    return db.memories[idx];
  },

  deleteMemory: (userId: string, id: string): boolean => {
    const db = readDb();
    const initialLen = db.memories.length;
    db.memories = db.memories.filter(m => !(m.id === id && m.user_id === userId));
    if (db.memories.length !== initialLen) {
      writeDb(db);
      return true;
    }
    return false;
  },

  // Memory Vault
  getMemoryVaultItems: (userId: string): MemoryVaultItem[] => {
    const db = readDb();
    if (!db.memory_vault) db.memory_vault = [];
    return db.memory_vault.filter(mv => mv.user_id === userId);
  },

  createMemoryVaultItem: (userId: string, mv: Omit<MemoryVaultItem, 'id' | 'user_id' | 'created_at'>): MemoryVaultItem => {
    const db = readDb();
    if (!db.memory_vault) db.memory_vault = [];
    const newItem: MemoryVaultItem = {
      ...mv,
      id: generateUniqueId('vault'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.memory_vault.push(newItem);
    writeDb(db);
    return newItem;
  },

  createVaultItem: (userId: string, mv: Omit<MemoryVaultItem, 'id' | 'user_id' | 'created_at'>): MemoryVaultItem => {
    const db = readDb();
    if (!db.memory_vault) db.memory_vault = [];
    const newItem: MemoryVaultItem = {
      ...mv,
      id: generateUniqueId('vault'),
      user_id: userId,
      created_at: new Date().toISOString()
    };
    db.memory_vault.push(newItem);
    writeDb(db);
    return newItem;
  },

  updateMemoryVaultItem: (userId: string, id: string, updates: Partial<MemoryVaultItem>): MemoryVaultItem | undefined => {
    const db = readDb();
    if (!db.memory_vault) db.memory_vault = [];
    const idx = db.memory_vault.findIndex(mv => mv.id === id && mv.user_id === userId);
    if (idx === -1) return undefined;

    db.memory_vault[idx] = { 
      ...db.memory_vault[idx], 
      ...updates,
      updated_at: new Date().toISOString()
    };
    writeDb(db);
    return db.memory_vault[idx];
  },

  deleteMemoryVaultItem: (userId: string, id: string): boolean => {
    const db = readDb();
    if (!db.memory_vault) return false;
    const initialLen = db.memory_vault.length;
    db.memory_vault = db.memory_vault.filter(mv => !(mv.id === id && mv.user_id === userId));
    if (db.memory_vault.length !== initialLen) {
      writeDb(db);
      return true;
    }
    return false;
  },

  // Conversations & Messages
  getConversations: (userId: string): Conversation[] => {
    const db = readDb();
    return db.conversations.filter(c => c.user_id === userId);
  },

  getOrCreateConversation: (userId: string): Conversation => {
    const db = readDb();
    const userConvs = db.conversations
      .filter(c => c.user_id === userId)
      .sort((a, b) => new Date(b.updated_at || b.created_at || 0).getTime() - new Date(a.updated_at || a.created_at || 0).getTime());
    if (userConvs.length > 0) return userConvs[0];

    const newConv: Conversation = {
      id: generateUniqueId('conv'),
      user_id: userId,
      title: 'Main Chat Assistant',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    db.conversations.push(newConv);
    writeDb(db);
    return newConv;
  },

  createNewConversation: (userId: string): Conversation => {
    const db = readDb();
    const newConv: Conversation = {
      id: generateUniqueId('conv'),
      user_id: userId,
      title: 'Main Chat Assistant',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    db.conversations.push(newConv);
    writeDb(db);
    return newConv;
  },

  getMessages: (conversationId: string): Message[] => {
    const db = readDb();
    return db.messages.filter(m => m.conversation_id === conversationId);
  },

  createMessage: (conversationId: string, m: Omit<Message, 'id' | 'conversation_id' | 'created_at'>): Message => {
    const db = readDb();
    const newMessage: Message = {
      ...m,
      id: generateUniqueId('msg'),
      conversation_id: conversationId,
      created_at: new Date().toISOString()
    };
    db.messages.push(newMessage);

    // Update conversation updated_at
    const convIdx = db.conversations.findIndex(c => c.id === conversationId);
    if (convIdx !== -1) {
      db.conversations[convIdx].updated_at = new Date().toISOString();
    }

    writeDb(db);
    return newMessage;
  },

  clearMessages: (conversationId: string): void => {
    const db = readDb();
    db.messages = db.messages.filter(m => m.conversation_id !== conversationId);
    writeDb(db);
  },

  // Notifications
  getNotifications: (userId: string): Notification[] => {
    const db = readDb();
    return db.notifications.filter(n => n.user_id === userId);
  },

  createNotification: (userId: string, title: string, text: string): Notification => {
    const db = readDb();
    const newNotif: Notification = {
      id: generateUniqueId('notif'),
      user_id: userId,
      title,
      text,
      date: new Date().toISOString(),
      read: false,
      created_at: new Date().toISOString()
    };
    db.notifications.push(newNotif);
    writeDb(db);
    return newNotif;
  },

  markNotificationsRead: (userId: string): void => {
    const db = readDb();
    db.notifications.forEach(n => {
      if (n.user_id === userId) {
        n.read = true;
      }
    });
    writeDb(db);
  },

  // Notification History / Activities
  getNotificationHistory: (userId: string): any[] => {
    const db = readDb();
    // Only this student's activity. (This used to return every user's rows: the argument
    // was ignored, so one student's activity log could be read by another.)
    return (db.notification_history || []).filter(item => item.user_id === userId);
  },

  createNotificationHistory: (userId: string, item: { type: string; title: string; description: string; source_id?: string; status: string; metadata?: any }): any => {
    const db = readDb();
    if (!db.notification_history) db.notification_history = [];
    const newItem = {
      id: generateUniqueId('act'),
      user_id: userId,
      type: item.type,
      title: item.title,
      description: item.description,
      source_id: item.source_id,
      status: item.status || 'completed',
      metadata: item.metadata || {},
      created_at: new Date().toISOString()
    };
    db.notification_history.push(newItem);
    writeDb(db);
    return newItem;
  },

  deleteNotificationHistory: (userId: string, id: string): boolean => {
    const db = readDb();
    if (!db.notification_history) return false;
    const initialLen = db.notification_history.length;
    db.notification_history = db.notification_history.filter(item => !(item.id === id && item.user_id === userId));
    if (db.notification_history.length !== initialLen) {
      writeDb(db);
      return true;
    }
    return false;
  }
};
