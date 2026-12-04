import { z } from 'zod';
import { dbService } from '../server/db.js';
import { planningEngine } from '../utils/container.js';
import type { Plan, PlanTimelineItem } from '../types/index.js';
import { ToolDefinition, ToolError, ToolContext } from './ToolRegistry.js';
import { clockTimeField, idField, isoDateField, normalizeClock, normalizeText, priorityField } from './shared.js';
import { isClockTime } from '../utils/timezone.js';

/**
 * Planning tools + the deterministic day scheduler behind them.
 *
 * A plan is its own saved record (a timeline of blocks for one date). It is not a set of
 * reminders: reminders for the blocks are only created when the student asks for them.
 */

// ---------------------------------------------------------------------------------------
// Deterministic scheduler
// ---------------------------------------------------------------------------------------

export interface SchedulerTask {
  title: string;
  durationMinutes?: number;
  fixedStartTime?: string;
  deadlineTime?: string;
  priority?: 'low' | 'medium' | 'high';
}

export interface ScheduledBlock {
  title: string;
  start: number;
  end: number;
  priority: 'low' | 'medium' | 'high';
  kind: 'task' | 'break';
}

export interface ScheduleOutcome {
  blocks: ScheduledBlock[];
  unscheduled: Array<{ title: string; reason: string }>;
  assumptions: string[];
  /** Existing commitments the schedule was built around. */
  keptFree: Array<{ title: string; start: number; end: number }>;
}

interface Occupied {
  start: number;
  end: number;
  title: string;
  kind: 'event' | 'task' | 'break';
}

const GRID_MINUTES = 5;
const DEFAULT_TASK_MINUTES = 60;
const MAX_FOCUS_BLOCK_MINUTES = 90;
const SPLIT_ABOVE_MINUTES = 120;
const PRIORITY_RANK: Record<string, number> = { high: 0, medium: 1, low: 2 };

export function toMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
}

export function fromMinutes(total: number): string {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(total)));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  if (minutes % 30 === 0) return `${minutes / 60}h`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}min`;
}

function overlaps(start: number, end: number, other: { start: number; end: number }, gap: number): boolean {
  return start < other.end + gap && other.start - gap < end;
}

export function buildDaySchedule(params: {
  tasks: SchedulerTask[];
  windowStart: number;
  windowEnd: number;
  busy: Array<{ title: string; start: number; end: number }>;
  breakMinutes: number;
}): ScheduleOutcome {
  const { tasks, windowStart, windowEnd, breakMinutes } = params;
  const occupied: Occupied[] = params.busy.map(b => ({ ...b, kind: 'event' as const }));
  const blocks: ScheduledBlock[] = [];
  const unscheduled: Array<{ title: string; reason: string }> = [];
  const assumptions: string[] = [];

  const isFree = (start: number, end: number): boolean =>
    !occupied.some(o => overlaps(start, end, o, o.kind === 'break' ? 0 : breakMinutes));

  const place = (title: string, start: number, end: number, priority: ScheduledBlock['priority'], kind: ScheduledBlock['kind']) => {
    blocks.push({ title, start, end, priority, kind });
    occupied.push({ title, start, end, kind });
  };

  // 1. Fixed-time commitments first: they are not negotiable.
  const flexible: Array<SchedulerTask & { order: number }> = [];
  tasks.forEach((task, order) => {
    const priority = task.priority || 'medium';
    if (task.fixedStartTime && isClockTime(task.fixedStartTime)) {
      const start = toMinutes(task.fixedStartTime);
      const duration = task.durationMinutes && task.durationMinutes > 0 ? task.durationMinutes : DEFAULT_TASK_MINUTES;
      if (!task.durationMinutes) assumptions.push(`Assumed ${durationLabel(duration)} for "${task.title}".`);
      const end = Math.min(start + duration, 24 * 60);
      const clash = occupied.find(o => overlaps(start, end, o, 0));
      if (clash) {
        unscheduled.push({ title: task.title, reason: `it overlaps with "${clash.title}" (${fromMinutes(clash.start)}–${fromMinutes(clash.end)})` });
      } else {
        place(task.title, start, end, priority, 'task');
      }
    } else {
      flexible.push({ ...task, order });
    }
  });

  // 2. A real day needs a meal: reserve a lunch break when the window spans midday and
  //    there is a meaningful amount of work to place.
  const flexibleMinutes = flexible.reduce((sum, t) => sum + (t.durationMinutes || DEFAULT_TASK_MINUTES), 0);
  if (windowStart <= 12 * 60 && windowEnd >= 14 * 60 && flexibleMinutes >= 180) {
    for (let start = 12 * 60 + 30; start + 45 <= Math.min(14 * 60 + 30, windowEnd); start += 15) {
      if (!occupied.some(o => overlaps(start, start + 45, o, 0))) {
        place('Lunch break', start, start + 45, 'low', 'break');
        break;
      }
    }
  }

  // 3. Flexible work: deadlines first, then priority, then the order the student gave.
  flexible.sort((a, b) => {
    const deadlineA = a.deadlineTime && isClockTime(a.deadlineTime) ? toMinutes(a.deadlineTime) : Infinity;
    const deadlineB = b.deadlineTime && isClockTime(b.deadlineTime) ? toMinutes(b.deadlineTime) : Infinity;
    return deadlineA - deadlineB
      || PRIORITY_RANK[a.priority || 'medium'] - PRIORITY_RANK[b.priority || 'medium']
      || a.order - b.order;
  });

  for (const task of flexible) {
    const priority = task.priority || 'medium';
    const total = task.durationMinutes && task.durationMinutes > 0 ? task.durationMinutes : DEFAULT_TASK_MINUTES;
    if (!task.durationMinutes) assumptions.push(`Assumed ${durationLabel(total)} for "${task.title}".`);
    const latestEnd = Math.min(windowEnd, task.deadlineTime && isClockTime(task.deadlineTime) ? toMinutes(task.deadlineTime) : windowEnd);

    // Long stretches are split into focus blocks with a break in between.
    const chunks: number[] = [];
    if (total > SPLIT_ABOVE_MINUTES) {
      const count = Math.ceil(total / MAX_FOCUS_BLOCK_MINUTES);
      const base = Math.floor(total / count / GRID_MINUTES) * GRID_MINUTES;
      for (let i = 0; i < count; i++) chunks.push(i === count - 1 ? total - base * (count - 1) : base);
    } else {
      chunks.push(total);
    }

    const placed: Array<{ start: number; end: number }> = [];
    let cursor = windowStart;
    let failed = false;
    for (const chunk of chunks) {
      let found = -1;
      for (let start = Math.ceil(cursor / GRID_MINUTES) * GRID_MINUTES; start + chunk <= latestEnd; start += GRID_MINUTES) {
        if (isFree(start, start + chunk)) {
          found = start;
          break;
        }
      }
      if (found < 0) {
        failed = true;
        break;
      }
      placed.push({ start: found, end: found + chunk });
      // Reserve immediately so the next chunk (and its break) is placed after this one.
      occupied.push({ title: task.title, start: found, end: found + chunk, kind: 'task' });
      cursor = found + chunk + breakMinutes;
    }

    if (failed) {
      // Roll back any partial placement of this task.
      for (const part of placed) {
        const index = occupied.findIndex(o => o.kind === 'task' && o.title === task.title && o.start === part.start && o.end === part.end);
        if (index >= 0) occupied.splice(index, 1);
      }
      const limit = task.deadlineTime && isClockTime(task.deadlineTime) ? `before ${task.deadlineTime}` : `between ${fromMinutes(windowStart)} and ${fromMinutes(windowEnd)}`;
      unscheduled.push({ title: task.title, reason: `there is no free ${durationLabel(total)} left ${limit}` });
      continue;
    }

    placed.forEach((part, index) => {
      const title = placed.length > 1 ? `${task.title} (part ${index + 1}/${placed.length})` : task.title;
      blocks.push({ title, start: part.start, end: part.end, priority, kind: 'task' });
    });
  }

  blocks.sort((a, b) => a.start - b.start);
  return { blocks, unscheduled, assumptions, keptFree: params.busy.slice().sort((a, b) => a.start - b.start) };
}

// ---------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------

const PlanRecord = z.looseObject({
  id: z.string(),
  date: z.string(),
  timeline: z.array(z.looseObject({ time: z.string(), title: z.string() }))
});

const TaskInput = z.object({
  title: z.string().trim().min(1).max(160),
  duration_minutes: z.number().int().min(5).max(720).optional(),
  fixed_start_time: clockTimeField.optional(),
  deadline_time: clockTimeField.optional(),
  priority: priorityField.optional()
});

function ownedPlan(userId: string, id: string): Plan {
  const plan = (dbService.getDb().plans || []).find(p => p.id === id && p.user_id === userId);
  if (!plan) throw new ToolError('not_found', 'Plan not found');
  return plan;
}

function toTimeline(blocks: ScheduledBlock[], createReminders: boolean): PlanTimelineItem[] {
  const stamp = Date.now();
  return blocks.map((block, index) => ({
    id: `time-${index + 1}-${stamp}-${Math.random().toString(36).slice(2, 6)}`,
    time: `${fromMinutes(block.start)} - ${fromMinutes(block.end)}`,
    title: block.title,
    duration: durationLabel(block.end - block.start),
    color: block.kind === 'break' ? 'slate' : block.priority === 'high' ? 'blue' : block.priority === 'low' ? 'teal' : 'purple',
    priority: block.priority,
    reminder_enabled: createReminders && block.kind === 'task'
  }));
}

function parseTimelineBlock(item: PlanTimelineItem): { start: number; end: number } | null {
  const match = (item.time || '').match(/(\d{1,2}:\d{2})\s*[-–]\s*(\d{1,2}:\d{2})/);
  if (!match || !isClockTime(match[1]) || !isClockTime(match[2])) return null;
  return { start: toMinutes(match[1]), end: toMinutes(match[2]) };
}

function busyFromEvents(ctx: ToolContext, date: string): Array<{ title: string; start: number; end: number }> {
  return dbService.getEvents(ctx.userId)
    .filter(e => e.date === date && isClockTime(e.time))
    .map(e => {
      const start = toMinutes(normalizeClock(e.time));
      return { title: e.title, start, end: Math.min(start + 60, 24 * 60) };
    });
}

function savePlan(ctx: ToolContext, date: string, timeline: PlanTimelineItem[], suggestions: string, rationale: string[]): { plan: Plan; replaced: boolean } {
  const existing = dbService.getPlans(ctx.userId).find(p => p.date === date);
  if (existing) {
    // One plan per day: a new plan for the same date replaces the previous timeline.
    const plan = dbService.transact(db => {
      const row = db.plans.find(p => p.id === existing.id && p.user_id === ctx.userId)!;
      row.timeline = timeline;
      row.suggestions = suggestions;
      (row as any).rationale = rationale;
      (row as any).updated_at = new Date().toISOString();
      return { ...row };
    });
    return { plan, replaced: true };
  }
  // The reasons behind the schedule are stored with it, so "why this plan?" can be answered
  // later from what was actually decided instead of being made up.
  return { plan: dbService.createPlan(ctx.userId, { date, timeline, suggestions, rationale } as any), replaced: false };
}

/** Keeps the order and the gaps between blocks while durations change; never overlaps an event. */
function cascade(
  blocks: Array<{ item: PlanTimelineItem; start: number; end: number }>,
  originals: Array<{ start: number; end: number }>,
  busy: Array<{ title: string; start: number; end: number }>
): boolean {
  for (let i = 0; i < blocks.length; i++) {
    const duration = blocks[i].end - blocks[i].start;
    let start = blocks[i].start;
    if (i > 0) {
      const originalGap = Math.max(0, originals[i].start - originals[i - 1].end);
      start = blocks[i - 1].end + originalGap;
    }
    // Step over any existing commitment the shifted block would now run into.
    let moved = true;
    while (moved) {
      moved = false;
      for (const event of busy) {
        if (overlaps(start, start + duration, event, 0)) {
          start = event.end;
          moved = true;
        }
      }
    }
    if (start + duration > 24 * 60) return false;
    blocks[i].start = start;
    blocks[i].end = start + duration;
    blocks[i].item = { ...blocks[i].item, time: `${fromMinutes(start)} - ${fromMinutes(start + duration)}`, duration: durationLabel(duration) };
  }
  return true;
}

const generateStudyPlan: ToolDefinition = {
  name: 'generate_study_plan',
  description: 'Build and save a realistic schedule for one day from a list of tasks, durations, priorities, deadlines and the time the student is available. Works around existing events and adds breaks.',
  kind: 'write',
  inputSchema: z.object({
    date: isoDateField,
    tasks: z.array(TaskInput).min(1).max(20),
    available_from: clockTimeField.optional(),
    available_until: clockTimeField.optional(),
    break_minutes: z.number().int().min(0).max(60).optional(),
    create_reminders: z.boolean().optional(),
    notes: z.string().max(600).optional()
  }),
  outputSchema: z.object({
    plan: PlanRecord,
    replaced_existing: z.boolean(),
    unscheduled: z.array(z.object({ title: z.string(), reason: z.string() })),
    assumptions: z.array(z.string()),
    kept_free_for: z.array(z.object({ title: z.string(), time: z.string() })),
    reminders_created: z.boolean()
  }),
  async handler(input, ctx) {
    if (input.date < ctx.now.date) throw new ToolError('invalid_input', `The plan date (${input.date}) has already passed`);

    let windowStart = input.available_from ? toMinutes(normalizeClock(input.available_from)) : 8 * 60;
    const windowEnd = input.available_until ? toMinutes(normalizeClock(input.available_until)) : 22 * 60;
    if (windowEnd <= windowStart) throw new ToolError('invalid_input', 'The available time window is empty: the end must be after the start');

    const assumptions: string[] = [];
    if (!input.available_from && !input.available_until) assumptions.push('Assumed you are available from 08:00 to 22:00.');
    if (input.date === ctx.now.date) {
      const nowMinutes = Math.ceil((toMinutes(ctx.now.time) + 5) / GRID_MINUTES) * GRID_MINUTES;
      if (nowMinutes > windowStart) {
        windowStart = nowMinutes;
        assumptions.push(`Started the plan from now (${fromMinutes(nowMinutes)}), since earlier today has passed.`);
      }
      if (windowEnd <= windowStart) throw new ToolError('conflict', 'There is no available time left today for this plan');
    }

    const outcome = buildDaySchedule({
      tasks: input.tasks.map((t: z.infer<typeof TaskInput>) => ({
        title: t.title.trim(),
        durationMinutes: t.duration_minutes,
        fixedStartTime: t.fixed_start_time ? normalizeClock(t.fixed_start_time) : undefined,
        deadlineTime: t.deadline_time ? normalizeClock(t.deadline_time) : undefined,
        priority: t.priority
      })),
      windowStart,
      windowEnd,
      busy: busyFromEvents(ctx, input.date),
      breakMinutes: input.break_minutes ?? 10
    });

    if (!outcome.blocks.some(b => b.kind === 'task')) {
      const why = outcome.unscheduled.map(u => `"${u.title}": ${u.reason}`).join('; ');
      throw new ToolError('conflict', `None of the tasks could be scheduled. ${why}`);
    }

    const createReminders = input.create_reminders === true;
    const timeline = toTimeline(outcome.blocks, createReminders);
    const suggestions = [
      input.notes?.trim(),
      outcome.unscheduled.length ? `Could not fit: ${outcome.unscheduled.map(u => u.title).join(', ')}.` : ''
    ].filter(Boolean).join(' ') || 'Plan built from the tasks and time you gave.';

    const rationale: string[] = [
      'Tasks with a deadline are placed first, then high-priority tasks, then the others in the order you gave them.',
      ...(outcome.blocks.some(b => /\(part \d+\/\d+\)/.test(b.title)) ? ['Tasks longer than two hours are split into focus blocks with a break in between.'] : []),
      ...(outcome.blocks.some(b => b.kind === 'break') ? ['A lunch break is reserved because the plan runs across midday.'] : []),
      ...outcome.keptFree.map(k => `${fromMinutes(k.start)} - ${fromMinutes(k.end)} is kept free for "${k.title}", which is already in your events.`),
      ...assumptions,
      ...outcome.assumptions,
      ...outcome.unscheduled.map(u => `"${u.title}" was left out because ${u.reason}.`),
      ...(input.notes?.trim() ? [input.notes.trim()] : [])
    ];
    const { plan, replaced } = savePlan(ctx, input.date, timeline, suggestions, rationale);
    if (!dbService.getPlans(ctx.userId).some(p => p.id === plan.id)) {
      throw new ToolError('internal_error', 'The plan could not be saved');
    }

    dbService.createNotificationHistory(ctx.userId, {
      type: 'PLANNING',
      title: replaced ? 'Plan Updated' : 'Plan Created',
      description: `Daily plan for ${input.date} with ${timeline.length} blocks.`,
      source_id: plan.id,
      status: 'completed',
      metadata: { date: input.date, items_count: timeline.length }
    });

    // Reminders for plan blocks exist only when the student asked for them.
    if (createReminders) {
      await planningEngine.updatePlanning(ctx.userId, plan.id, {});
    }

    return {
      data: {
        plan,
        replaced_existing: replaced,
        unscheduled: outcome.unscheduled,
        assumptions: [...assumptions, ...outcome.assumptions],
        kept_free_for: outcome.keptFree.map(k => ({ title: k.title, time: `${fromMinutes(k.start)} - ${fromMinutes(k.end)}` })),
        reminders_created: createReminders
      },
      recordId: plan.id,
      recordKind: 'plan'
    };
  }
};

const getStudyPlan: ToolDefinition = {
  name: 'get_study_plan',
  description: 'Retrieve the student\'s saved plan for a date (or the most recent / next upcoming plan when no date is given).',
  kind: 'read',
  inputSchema: z.object({ date: isoDateField.optional(), plan_id: idField.optional() }),
  outputSchema: z.object({ plan: PlanRecord.nullable(), available_dates: z.array(z.string()) }),
  handler(input, ctx) {
    const plans = dbService.getPlans(ctx.userId);
    const availableDates = [...new Set(plans.map(p => p.date))].sort().slice(-10);
    let plan: Plan | undefined;
    if (input.plan_id) plan = ownedPlan(ctx.userId, input.plan_id);
    else if (input.date) plan = plans.find(p => p.date === input.date);
    else {
      const upcoming = plans.filter(p => p.date >= ctx.now.date).sort((a, b) => a.date.localeCompare(b.date));
      plan = upcoming[0] || plans[0];
    }
    return { data: { plan: plan || null, available_dates: availableDates }, recordId: plan?.id, recordKind: plan ? 'plan' : undefined };
  }
};

const updateStudyPlan: ToolDefinition = {
  name: 'update_study_plan',
  description: 'Modify a saved plan: move a block to a new start time, remove blocks, or add tasks into the remaining free time.',
  kind: 'write',
  inputSchema: z.object({
    plan_id: idField,
    move: z.array(z.object({ title: z.string().min(1).max(160), start_time: clockTimeField })).max(10).optional(),
    remove: z.array(z.string().min(1).max(160)).max(10).optional(),
    add: z.array(TaskInput).max(10).optional(),
    resize: z.array(z.object({
      title: z.string().min(1).max(160).optional(),
      index: z.number().int().min(1).max(40).optional(),
      delta_minutes: z.number().int().min(-600).max(600).optional(),
      duration_minutes: z.number().int().min(5).max(720).optional()
    }).refine(r => (r.title !== undefined || r.index !== undefined) && (r.delta_minutes !== undefined || r.duration_minutes !== undefined), {
      message: 'a block (title or position) and a new length are required'
    })).max(10).optional(),
    available_from: clockTimeField.optional(),
    available_until: clockTimeField.optional()
  }).refine(v => (v.move?.length || 0) + (v.remove?.length || 0) + (v.add?.length || 0) + (v.resize?.length || 0) > 0, {
    message: 'at least one change (move, remove, add or resize) is required'
  }),
  outputSchema: z.object({
    plan: PlanRecord,
    changes: z.array(z.string()),
    not_applied: z.array(z.object({ title: z.string(), reason: z.string() }))
  }),
  handler(input, ctx) {
    const plan = ownedPlan(ctx.userId, input.plan_id);
    const changes: string[] = [];
    const notApplied: Array<{ title: string; reason: string }> = [];

    type Working = { item: PlanTimelineItem; start: number; end: number };
    let working: Working[] = [];
    for (const item of plan.timeline || []) {
      const span = parseTimelineBlock(item);
      if (span) working.push({ item, ...span });
    }

    const findBlock = (title: string) => {
      const needle = normalizeText(title);
      return working.find(w => normalizeText(w.item.title) === needle) || working.find(w => normalizeText(w.item.title).includes(needle));
    };

    for (const title of input.remove || []) {
      const block = findBlock(title);
      if (!block) {
        notApplied.push({ title, reason: 'no block with that name is in the plan' });
        continue;
      }
      working = working.filter(w => w !== block);
      changes.push(`Removed "${block.item.title}".`);
    }

    for (const move of input.move || []) {
      const block = findBlock(move.title);
      if (!block) {
        notApplied.push({ title: move.title, reason: 'no block with that name is in the plan' });
        continue;
      }
      const start = toMinutes(normalizeClock(move.start_time));
      const end = start + (block.end - block.start);
      if (end > 24 * 60) {
        notApplied.push({ title: block.item.title, reason: 'it would run past midnight' });
        continue;
      }
      const clash = working.find(w => w !== block && overlaps(start, end, w, 0));
      const eventClash = busyFromEvents(ctx, plan.date).find(e => overlaps(start, end, e, 0));
      if (clash || eventClash) {
        notApplied.push({ title: block.item.title, reason: `${move.start_time} overlaps with "${clash ? clash.item.title : eventClash!.title}"` });
        continue;
      }
      block.start = start;
      block.end = end;
      block.item = { ...block.item, time: `${fromMinutes(start)} - ${fromMinutes(end)}` };
      changes.push(`Moved "${block.item.title}" to ${fromMinutes(start)}.`);
    }

    if (input.resize && input.resize.length > 0) {
      working.sort((a, b) => a.start - b.start);
      // Positions ("the second activity") count the work blocks, not breaks.
      const workBlocks = working.filter(w => !/break|pause/i.test(w.item.title));
      const originals = working.map(w => ({ start: w.start, end: w.end }));
      const snapshot = working.map(w => ({ ...w, item: { ...w.item } }));
      const applied: string[] = [];
      for (const change of input.resize as Array<{ title?: string; index?: number; delta_minutes?: number; duration_minutes?: number }>) {
        const block = change.index !== undefined ? workBlocks[change.index - 1] : findBlock(change.title!);
        const label = change.title || `#${change.index}`;
        if (!block) {
          notApplied.push({ title: label, reason: 'no such block in the plan' });
          continue;
        }
        const current = block.end - block.start;
        const next = change.duration_minutes !== undefined ? change.duration_minutes : current + (change.delta_minutes || 0);
        if (next < 10) {
          notApplied.push({ title: block.item.title, reason: 'it would become shorter than ten minutes' });
          continue;
        }
        block.end = block.start + next;
        applied.push(`"${block.item.title}" is now ${durationLabel(next)} (was ${durationLabel(current)}).`);
      }
      if (applied.length > 0) {
        if (cascade(working, originals, busyFromEvents(ctx, plan.date))) {
          changes.push(...applied);
        } else {
          // The new lengths do not fit in the day: put everything back.
          working = snapshot;
          notApplied.push({ title: 'resize', reason: 'the plan would run past midnight' });
        }
      }
    }

    if (input.add && input.add.length > 0) {
      const windowStart = input.available_from ? toMinutes(normalizeClock(input.available_from)) : Math.min(8 * 60, ...working.map(w => w.start));
      const windowEnd = input.available_until ? toMinutes(normalizeClock(input.available_until)) : Math.max(22 * 60, ...working.map(w => w.end));
      const outcome = buildDaySchedule({
        tasks: input.add.map((t: z.infer<typeof TaskInput>) => ({
          title: t.title.trim(),
          durationMinutes: t.duration_minutes,
          fixedStartTime: t.fixed_start_time ? normalizeClock(t.fixed_start_time) : undefined,
          deadlineTime: t.deadline_time ? normalizeClock(t.deadline_time) : undefined,
          priority: t.priority
        })),
        windowStart,
        windowEnd,
        busy: [
          ...busyFromEvents(ctx, plan.date),
          ...working.map(w => ({ title: w.item.title, start: w.start, end: w.end }))
        ],
        breakMinutes: 10
      });
      for (const item of toTimeline(outcome.blocks.filter(b => b.kind === 'task'), false)) {
        const span = parseTimelineBlock(item)!;
        working.push({ item, ...span });
        changes.push(`Added "${item.title}" at ${fromMinutes(span.start)}.`);
      }
      notApplied.push(...outcome.unscheduled);
    }

    if (changes.length === 0) {
      throw new ToolError('conflict', `No change could be applied. ${notApplied.map(n => `"${n.title}": ${n.reason}`).join('; ')}`);
    }

    working.sort((a, b) => a.start - b.start);
    const updated = dbService.transact(db => {
      const row = db.plans.find(p => p.id === plan.id && p.user_id === ctx.userId)!;
      row.timeline = working.map(w => w.item);
      (row as any).updated_at = new Date().toISOString();
      return { ...row };
    });

    dbService.createNotificationHistory(ctx.userId, {
      type: 'PLANNING',
      title: 'Plan Updated',
      description: `Plan for ${plan.date} changed: ${changes.length} modification(s).`,
      source_id: plan.id,
      status: 'completed',
      metadata: { date: plan.date }
    });

    return { data: { plan: updated, changes, not_applied: notApplied }, recordId: plan.id, recordKind: 'plan' };
  }
};

export const planningTools: ToolDefinition[] = [generateStudyPlan, getStudyPlan, updateStudyPlan];
