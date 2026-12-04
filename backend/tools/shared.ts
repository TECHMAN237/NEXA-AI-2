import { z } from 'zod';
import { isClockTime, isIsoDate, zonedDateTimeToUtc } from '../utils/timezone.js';
import { ToolError, ToolContext } from './ToolRegistry.js';

/** Shared validation primitives for tool input schemas (no transforms: they must stay JSON-Schema representable). */

export const isoDateField = z.string().refine(isIsoDate, { message: 'must be a real calendar date formatted YYYY-MM-DD' });
export const clockTimeField = z.string().refine(isClockTime, { message: 'must be a 24-hour time formatted HH:MM' });
export const offsetsField = z.array(z.number().int().min(0).max(86400)).max(8);
export const priorityField = z.enum(['low', 'medium', 'high']);
export const repeatField = z.enum(['none', 'daily', 'weekly', 'monthly']);
export const idField = z.string().min(1).max(120);

export function normalizeClock(time: string): string {
  const [hours, minutes] = time.trim().split(':');
  return `${hours.padStart(2, '0')}:${minutes.slice(0, 2)}`;
}

/** Case-, accent- and punctuation-insensitive key for duplicate detection and matching. */
export function normalizeText(text: string): string {
  return (text || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Throws when a wall-clock date + time in the student's zone is already behind us. */
export function assertNotInPast(date: string, time: string, ctx: ToolContext, what: string): void {
  const instant = zonedDateTimeToUtc(date, time, ctx.timezone);
  if (!instant) throw new ToolError('invalid_input', `The ${what} date or time is not valid`);
  if (instant.getTime() < ctx.now.instant.getTime() - 60 * 1000) {
    throw new ToolError('invalid_input', `The ${what} time (${date} ${time}) has already passed`);
  }
}

export function clip(text: string, max: number): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1).trimEnd() + '…' : clean;
}
