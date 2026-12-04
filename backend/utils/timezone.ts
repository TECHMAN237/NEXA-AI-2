/**
 * Timezone utilities for the orchestration and notification engines.
 *
 * Reminders and events are stored as wall-clock values (`date: YYYY-MM-DD`, `time: HH:MM`)
 * in the student's own timezone — that is how the existing UI reads and fires them. These
 * helpers convert between that wall clock and real instants so "tomorrow" and "18:30"
 * mean the student's tomorrow and the student's 18:30, wherever the server runs.
 *
 * Accepted zone formats: IANA names ("Africa/Douala") and fixed offsets ("UTC+1", "UTC-07:30").
 * No external dependency: everything is built on Intl.DateTimeFormat.
 */

const FIXED_OFFSET = /^(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function fixedOffsetMinutes(zone: string): number | null {
  const trimmed = zone.trim();
  if (/^(UTC|GMT|Z)$/i.test(trimmed)) return 0;
  const match = trimmed.match(FIXED_OFFSET);
  if (!match) return null;
  const hours = Number.parseInt(match[2], 10);
  const minutes = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (hours > 14 || minutes > 59) return null;
  return (match[1] === '-' ? -1 : 1) * (hours * 60 + minutes);
}

export function isValidTimezone(zone: string | undefined | null): zone is string {
  if (!zone || typeof zone !== 'string' || !zone.trim()) return false;
  if (fixedOffsetMinutes(zone) !== null) return true;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone.trim() });
    return true;
  } catch {
    return false;
  }
}

export function serverTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** First valid zone among the candidates, else the server's own zone. */
export function resolveTimezone(...candidates: Array<string | undefined | null>): string {
  for (const candidate of candidates) {
    if (isValidTimezone(candidate)) return candidate.trim();
  }
  return serverTimezone();
}

function getFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    formatterCache.set(zone, formatter);
  }
  return formatter;
}

/** Offset of `zone` from UTC, in minutes, at the given instant (east of UTC is positive). */
export function timezoneOffsetMinutes(zone: string, instant: Date): number {
  const fixed = fixedOffsetMinutes(zone);
  if (fixed !== null) return fixed;
  const parts: Record<string, number> = {};
  for (const part of getFormatter(zone).formatToParts(instant)) {
    if (part.type !== 'literal') parts[part.type] = Number.parseInt(part.value, 10);
  }
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  return Math.round((asUtc - instant.getTime()) / 60000);
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface ZonedNow {
  timezone: string;
  /** The real instant this snapshot was taken at. */
  instant: Date;
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** HH:MM (24h) in the zone. */
  time: string;
  weekday: string;
  /**
   * A Date whose LOCAL fields (getFullYear/getHours/…) equal the zone's wall clock.
   * The existing date parsers (utils/reminderParser.ts) read local fields from their
   * `refDate`, so passing this makes "tomorrow"/"next Friday" resolve in the user's zone.
   */
  wallClock: Date;
}

export function getZonedNow(zone: string, now: Date = new Date()): ZonedNow {
  const offset = timezoneOffsetMinutes(zone, now);
  const shifted = new Date(now.getTime() + offset * 60000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth();
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    timezone: zone,
    instant: new Date(now.getTime()),
    date: `${year}-${pad(month + 1)}-${pad(day)}`,
    time: `${pad(hour)}:${pad(minute)}`,
    weekday: WEEKDAYS[shifted.getUTCDay()],
    wallClock: new Date(year, month, day, hour, minute, shifted.getUTCSeconds(), 0)
  };
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = value.match(DATE_RE);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

export function isClockTime(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = value.match(TIME_RE);
  if (!match) return false;
  return Number(match[1]) <= 23 && Number(match[2]) <= 59;
}

/**
 * Converts a wall-clock date + time in `zone` to the real instant.
 * Returns null for malformed input. Handles DST zones (second pass corrects the offset).
 */
export function zonedDateTimeToUtc(date: string, time: string, zone: string): Date | null {
  const dateMatch = typeof date === 'string' ? date.match(DATE_RE) : null;
  const timeMatch = typeof time === 'string' ? time.trim().match(TIME_RE) : null;
  if (!dateMatch || !timeMatch || !isIsoDate(date) || !isClockTime(time.trim())) return null;

  const naiveUtc = Date.UTC(
    Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]),
    Number(timeMatch[1]), Number(timeMatch[2]), timeMatch[3] ? Number(timeMatch[3]) : 0
  );
  const firstOffset = timezoneOffsetMinutes(zone, new Date(naiveUtc));
  let instant = naiveUtc - firstOffset * 60000;
  const secondOffset = timezoneOffsetMinutes(zone, new Date(instant));
  if (secondOffset !== firstOffset) instant = naiveUtc - secondOffset * 60000;
  return new Date(instant);
}

/** Adds whole days to a YYYY-MM-DD string (calendar arithmetic, zone-independent). */
export function addDays(date: string, days: number): string {
  const match = date.match(DATE_RE);
  if (!match) return date;
  const probe = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${probe.getUTCFullYear()}-${pad(probe.getUTCMonth() + 1)}-${pad(probe.getUTCDate())}`;
}
