export interface User {
  id: string;
  email: string;
  password?: string;
  full_name: string;
  created_at: string;
}

export interface Profile {
  id: string;
  user_id: string;
  email: string;
  full_name: string;
  avatar_url?: string;
  premium: boolean;
  language: string;
  theme: string;
  notifications_enabled: boolean;
  connected_apps: string[];
  created_at: string;
  academic_level?: string;
  institution?: string;
  field_of_study?: string;
  bio?: string;
  timezone?: string;
}

export interface Conversation {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  conversation_id: string;
  sender: 'user' | 'assistant';
  text: string;
  created_at: string;
  type: 'text' | 'voice' | 'system';
}

export interface Reminder {
  id: string;
  user_id: string;
  title: string;
  description?: string;
  date: string;
  time: string;
  repeat: 'none' | 'daily' | 'weekly' | 'monthly';
  priority: 'low' | 'medium' | 'high';
  voice_notification: boolean;
  active: boolean;
  created_at: string;
  category?: string;
  status?: 'draft' | 'scheduled' | 'triggered' | 'completed' | 'cancelled' | 'archived';
  selected_actions?: any[];
  sound_enabled?: boolean;
  sound_name?: string;
  voice_speed?: number;
  voice_name?: string;
  source_id?: string;
  scheduled_at?: string;
  /** Legacy flag still read by the context formatter; `status` is authoritative. */
  completed?: boolean;
  updated_at?: string;
  /**
   * When to notify, in minutes before the reminder time (0 = at the time).
   * e.g. [60, 30, 0] for 17:30, 18:00 and 18:30 on an 18:30 reminder.
   * Absent = deployment default (XENA_DEFAULT_REMINDER_OFFSETS_MINUTES).
   */
  notification_offsets_minutes?: number[];
  /** Set once the next occurrence of a recurring reminder has been created. */
  recurrence_spawned?: boolean;
}

export interface Task {
  id: string;
  user_id: string;
  title: string;
  date: string;
  time: string;
  duration_hours: number;
  priority: 'low' | 'medium' | 'high';
  status: 'pending' | 'completed' | 'in_progress';
  created_at: string;
  reminder_enabled?: boolean;
  /** Legacy flag still read by the context formatter; `status` is authoritative. */
  completed?: boolean;
}

export interface PlanTimelineItem {
  id: string;
  time: string;
  title: string;
  duration: string;
  color?: string;
  description?: string;
  priority?: 'low' | 'medium' | 'high';
  reminder_enabled?: boolean;
}

export interface Plan {
  id: string;
  user_id: string;
  date: string; // YYYY-MM-DD
  timeline: PlanTimelineItem[];
  suggestions: string;
  created_at: string;
}

export interface StudyPlanSlot {
  time: string;
  activity: string;
  // Optional detailed fields produced by some generators and read by the context formatter.
  subject?: string;
  start_time?: string;
  end_time?: string;
  duration_minutes?: number;
}

export interface StudyPlanDay {
  day: string;
  slots: StudyPlanSlot[];
}

export interface ExamProximityReminder {
  id: string;
  milestone: string;
  date: string;
  title: string;
  status: 'active' | 'scheduled' | 'sent';
}

export interface StudySubject {
  id: string;
  name: string;
  level: number; // Current level / confidence percentage (0-100)
  // Optional attributes written by the chat study flow and the UI.
  difficulty?: string;
  priority?: string;
  exam_date?: string;
}

export interface StudyTrackingData {
  id: string;
  user_id: string;
  normal_exam_date: string; // YYYY-MM-DD e.g. "2026-08-20"
  continuous_assessment_date: string; // YYYY-MM-DD e.g. "2026-06-10"
  subjects: StudySubject[];
  hours_per_day: number; // e.g. 2
  preferred_start_time: string; // e.g. "20:00"
  preferred_end_time: string; // e.g. "22:00"
  available_days: string[]; // e.g. ["Mon", "Tue", "Wed", "Thu", "Fri"]
  study_plan?: StudyPlanDay[];
  created_at: string;
  updated_at: string;
  // Legacy aliases still read by the context formatter (never written by current code).
  exam_date?: string;
  study_hours_per_day?: number;
  preferred_study_time?: string;
}

export interface Exam {
  id: string;
  user_id: string;
  course: string;
  exam_date: string; // YYYY-MM-DD
  difficulty: 'low' | 'medium' | 'high';
  study_hours_per_day: number;
  preferred_study_time: string; // e.g. "20:00 - 23:00"
  available_days: string[]; // e.g. ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
  remaining_chapters: number;
  progress: number; // e.g. 35
  created_at: string;
  auto_reminders?: boolean;
  reminder_intervals?: string[];
  study_plan?: StudyPlanDay[];
  exam_reminders?: ExamProximityReminder[];
}

export interface StudySession {
  id: string;
  user_id: string;
  exam_id: string;
  title: string;
  date: string;
  time: string;
  duration_minutes: number;
  status: 'scheduled' | 'completed';
  created_at: string;
}

export interface Event {
  id: string;
  user_id: string;
  title: string;
  date: string;
  time: string;
  location: string;
  description: string;
  reminder_time: string; // e.g., "30 minutes before"
  participants: string[]; // participant names or avatars
  created_at: string;
  updated_at?: string;
  /**
   * Advance notifications, in minutes before the event (0 = at the event / on the day).
   * e.g. [4320, 1440, 0] = three days before, the day before, and on the day.
   * Absent = deployment default (XENA_DEFAULT_EVENT_OFFSETS_MINUTES).
   */
  advance_notification_offsets_minutes?: number[];
}

export interface Memory {
  id: string;
  user_id: string;
  text: string;
  category: string;
  created_at: string;
  subject?: string;
  predicate?: string;
  object?: string;
  tags?: string[];
}

export interface MemoryVaultItem {
  id: string;
  user_id: string;
  title: string;
  content: string;
  category?: 'Personal' | 'Location' | 'Ideas' | 'Work' | 'Credentials' | 'General';
  tags?: string[];
  created_at: string;
  updated_at?: string;
}

export interface Notification {
  id: string;
  user_id: string;
  title: string;
  text: string;
  date: string;
  read: boolean;
  created_at: string;
}

export type SupportedIntentType = 
  | 'NORMAL_CHAT'
  | 'REMINDER'
  | 'PLANNING'
  | 'EVENT'
  | 'VIEW_UPCOMING_EVENTS'
  | 'QUERY_EVENTS'
  | 'STUDY_TRACKING'
  | 'MEMORY_VAULT'
  | 'PROFILE'
  | 'SETTINGS'
  | 'GENERAL_HELP'
  | 'AMBIGUOUS';

export interface SingleActionPayload {
  intent: SupportedIntentType;
  action: 'CREATE' | 'READ' | 'UPDATE' | 'DELETE' | 'SEARCH' | 'NO_OP';
  payload: Record<string, any>;
  confidence?: number;
}

// AI Intent output format with multi-intent detection & ambiguity support
export interface IntentClassification {
  intent: SupportedIntentType;
  intents?: SupportedIntentType[];
  actions?: SingleActionPayload[];
  extractedData?: {
    title?: string;
    date?: string;
    time?: string;
    course?: string;
    difficulty?: string;
    priority?: 'low' | 'medium' | 'high';
    location?: string;
    description?: string;
    content?: string;
    category?: string;
    [key: string]: any;
  };
  explanation: string;
  clarificationPrompt?: string;
  missingFields?: string[];
}

export interface SmartAction {
  id: string;
  type: "OPEN_APP" | "OPEN_DOCUMENT" | "SEND_NOTIFICATION" | "VOICE_ALERT";
  targetApp: string;
  executionTime: string;
  payload: any;
  status: "active" | "inactive";
}

export interface Activity {
  id: string;
  type: "REMINDER" | "EVENT" | "STUDY" | "PLANNING" | "AI_ACTION";
  title: string;
  description: string;
  timestamp: string;
  status: "completed" | "pending" | "failed";
  metadata?: any;
}

