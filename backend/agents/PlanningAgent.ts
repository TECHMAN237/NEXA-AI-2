import { z } from 'zod';
import { dbService } from '../server/db.js';
import { AllModelsFailedError, ModelRouter } from '../orchestration/ModelRouter.js';
import type { AgentResult, PlanTaskEntity } from '../orchestration/types.js';
import type { Plan } from '../types/index.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from '../memory/ContextManager.js';
import { isClockTime } from '../utils/timezone.js';
import { foldAccents } from '../utils/textFold.js';
import { availability, planTasks } from './intentHeuristics.js';
import { formatDateLabel } from './language.js';
import { AgentInput, L, clarification, failure, legacyResult } from './shared.js';

/**
 * Planning Agent — organises the student's tasks into a realistic, saved day plan.
 *
 * Two paths:
 *  - Straightforward requests (the student listed tasks and time) are scheduled
 *    deterministically; no model is involved.
 *  - Requests that need judgement (many constraints, or "plan my revision" with the tasks
 *    left to be derived from Study Tracking data) ask the advanced-reasoning model to
 *    propose the task breakdown. The proposal is validated, then placed by the same
 *    deterministic scheduler — so times never overlap and existing events are respected
 *    regardless of what the model suggested.
 *
 * A plan is a plan: reminders for its blocks are created only when the student asks.
 */

const AGENT = 'planning' as const;

const ProposalSchema = z.object({
  tasks: z.array(z.object({
    title: z.string().describe('Short, concrete block name, e.g. "Revise CSC305 — past papers".'),
    duration_minutes: z.number().describe('Between 20 and 180.'),
    priority: z.enum(['low', 'medium', 'high']),
    fixed_start_time: z.string().describe('24h HH:MM only if the student fixed a start time, else "".'),
    deadline_time: z.string().describe('24h HH:MM only if the student gave a deadline that day, else "".')
  })),
  rationale: z.string().describe('2-3 sentences, in the student\'s language, explaining the prioritisation. Refer only to the data provided.')
});

const PROPOSAL_SYSTEM_PROMPT = `You are the Planning Agent of Xena, an AI companion for students. Propose the list of work blocks for ONE day. A separate scheduler will place them on the timeline, so do not assign clock times unless the student fixed one.

Rules:
- Use only the information provided: the student's request, their listed tasks, their study-tracking records and their existing events. Never invent subjects, exams, deadlines or commitments.
- Keep every task the student explicitly listed, with the duration they gave.
- When deriving study blocks from study-tracking records, give more time to subjects with lower confidence and to exams that are closer.
- The total duration must fit comfortably in the available time, leaving room for breaks. Prefer fewer, realistic blocks over an overloaded day.
- Each block: 20 to 180 minutes.
- Write titles and the rationale in the student's language.
${UNTRUSTED_DATA_RULE}`;

// Stems, so "revision", "révisions" and "studying" all count (a trailing \b after a stem never matched them).
const STUDY_WORDS = /\b(?:stud(?:y|ies|ying)|revis\w*|exams?|subjects?|courses?|weak\w*|[ée]tud\w*|r[ée]vis\w*|examens?|mati[èe]res?|cours)\b/i;
const REMINDER_WORDS = /\b(remind me|with reminders|and remind|add reminders|set reminders|rappelle[- ]moi|avec (?:des )?rappels)\b/i;
const REMOVE_WORDS = /\b(remove|delete|drop|cancel|take out|skip|supprime|enl[èe]ve|retire|annule)\b/i;
const EXPLAIN_WORDS = /\b(?:why|explain|how come|reason(?:s|ing)?|justify|pourquoi|explique[rz]?|raison)\b/i;

const ORDINALS: Array<[RegExp, number]> = [
  [/\b(?:first|1st|premi[èe]re?)\b/i, 1],
  [/\b(?:second|2nd|deuxi[èe]me|seconde?)\b/i, 2],
  [/\b(?:third|3rd|troisi[èe]me)\b/i, 3],
  [/\b(?:fourth|4th|quatri[èe]me)\b/i, 4],
  [/\b(?:fifth|5th|cinqui[èe]me)\b/i, 5]
];
const SHORTER = /\b(?:shorter|less time|reduce|shorten|cut down|trim|plus court|moins de temps|r[ée]dui[st]|raccourci[st]?)\b/i;
const LONGER = /\b(?:longer|more time|extend|lengthen|extra time|plus long|plus de temps|rallonge|prolonge)\b/i;

/**
 * Reads relative edits to an existing plan: "make the second activity shorter and give
 * more time to the first one" -> [{index: 2, delta: -30}, {index: 1, delta: +30}].
 * An explicit amount ("by 45 minutes", "by an hour") replaces the default step of 30 minutes.
 */
export function parseResizeRequests(text: string): Array<{ index: number; delta_minutes: number }> {
  const requests: Array<{ index: number; delta_minutes: number }> = [];
  for (const clause of text.split(/\s+(?:and|et|then|puis)\s+|[,;]/i)) {
    const ordinal = ORDINALS.find(([pattern]) => pattern.test(clause));
    const index = ordinal ? ordinal[1] : (/\blast\b|\bderni[èe]re?\b/i.test(clause) ? -1 : 0);
    const direction = SHORTER.test(clause) ? -1 : LONGER.test(clause) ? 1 : 0;
    if (!index || !direction) continue;
    const amount = clause.match(/\bby\s+(?:an?\s+|une?\s+)?(\d+)?\s*(hours?|hrs?|heures?|minutes?|mins?)/i) || clause.match(/\bde\s+(\d+)\s*(heures?|minutes?)/i);
    let step = 30;
    if (amount) {
      const value = amount[1] ? Number(amount[1]) : 1;
      step = /^h/i.test(amount[2]) ? value * 60 : value;
    }
    requests.push({ index, delta_minutes: direction * step });
  }
  return requests;
}

function timelineText(plan: Plan, input: AgentInput): string {
  const blocks = plan.timeline || [];
  if (input.channel === 'voice') {
    return blocks.map(b => `${b.time.replace(' - ', L(input.lang, ' to ', ' à '))}, ${b.title}`).join('; ') + '.';
  }
  return blocks.map(b => `- **${b.time}** — ${b.title}`).join('\n');
}

export class PlanningAgent {
  readonly name = AGENT;

  constructor(private router: ModelRouter) {}

  async handle(input: AgentInput, trace?: RequestTrace, complexity: 'simple' | 'moderate' | 'complex' = 'simple', signal?: AbortSignal): Promise<AgentResult> {
    switch (input.action.intent) {
      case 'generate_plan': return this.generate(input, trace, complexity, signal);
      case 'retrieve_plan': return this.retrieve(input);
      case 'update_plan': return this.update(input);
      default:
        return failure(AGENT, input.action.intent, 'Unsupported planning operation.');
    }
  }

  private async deriveFromStudyData(input: AgentInput): Promise<{ tasks: PlanTaskEntity[]; data: any } | null> {
    const tracking = await input.tools.execute('get_study_tracking_data', {}, input.toolCtx);
    if (!tracking.ok || !tracking.data.has_data || tracking.data.subjects.length === 0) return null;
    const subjects: Array<{ name: string; confidence: number }> = tracking.data.subjects;
    const hours: number = tracking.data.hours_per_day || 2;
    const totalMinutes = Math.min(360, Math.max(60, hours * 60));

    // Weight each subject by how much confidence is missing; the weakest get the most time.
    const ranked = subjects.slice().sort((a, b) => a.confidence - b.confidence).slice(0, 4);
    const weights = ranked.map(s => Math.max(10, 100 - s.confidence));
    const weightSum = weights.reduce((a, b) => a + b, 0);
    const tasks = ranked.map((subject, index) => ({
      title: L(input.lang, `Study ${subject.name}`, `Réviser ${subject.name}`),
      durationMinutes: Math.max(30, Math.round((totalMinutes * weights[index] / weightSum) / 15) * 15),
      priority: (subject.confidence < 50 ? 'high' : subject.confidence < 75 ? 'medium' : 'low') as 'high' | 'medium' | 'low'
    }));
    return { tasks, data: tracking.data };
  }

  private async proposeWithModel(
    input: AgentInput, date: string, tasks: PlanTaskEntity[], studyData: any | null, trace?: RequestTrace, signal?: AbortSignal
  ): Promise<{ tasks: PlanTaskEntity[]; rationale: string } | null> {
    if (!this.router.hasModelFor('complex_planning')) return null;
    const events = dbService.getEvents(input.userId)
      .filter(e => e.date === date)
      .map(e => `${isClockTime(e.time) ? e.time : 'all day'} — ${e.title}`);
    const records = [
      `Plan date: ${date} (today is ${input.ctx.now.weekday} ${input.ctx.now.date}, ${input.ctx.now.time})`,
      `Available: ${input.action.entities.availableFrom || '08:00'} to ${input.action.entities.availableUntil || '22:00'}`,
      `Tasks the student listed: ${tasks.length ? tasks.map(t => `${t.title}${t.durationMinutes ? ` (${t.durationMinutes} min)` : ''}${t.fixedStartTime ? ` at ${t.fixedStartTime}` : ''}${t.deadlineTime ? ` before ${t.deadlineTime}` : ''}`).join('; ') : 'none'}`,
      `Existing events that day: ${events.length ? events.join('; ') : 'none'}`,
      studyData
        ? `Study tracking: subjects ${studyData.subjects.map((s: any) => `${s.name} ${s.confidence}%`).join(', ') || 'none'}; upcoming ${studyData.upcoming.map((u: any) => `${u.label} on ${u.date} (${u.days_left} days)`).join(', ') || 'none'}; study time ${studyData.hours_per_day ?? 'not set'} h/day`
        : 'Study tracking: nothing recorded'
    ].join('\n');

    try {
      const response = await this.router.generateStructured('complex_planning', {
        system: PROPOSAL_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: `${wrapUntrusted('student_records', records)}\n\nStudent's request:\n${JSON.stringify(input.text)}\n\nPropose the work blocks for this day.` }],
        schema: ProposalSchema,
        schemaName: 'PlanProposal',
        signal
      }, { trace });

      const listed = new Set(tasks.map(t => t.title.toLowerCase()));
      const proposed: PlanTaskEntity[] = response.data.tasks
        .filter(t => t.title && t.title.trim().length > 1)
        .slice(0, 12)
        .map(t => ({
          title: t.title.trim().slice(0, 160),
          durationMinutes: Math.min(180, Math.max(20, Math.round(t.duration_minutes) || 60)),
          priority: t.priority,
          fixedStartTime: isClockTime(t.fixed_start_time) ? t.fixed_start_time : undefined,
          deadlineTime: isClockTime(t.deadline_time) ? t.deadline_time : undefined
        }));
      if (proposed.length === 0) return null;
      // A proposal may refine or reorder, but must not silently drop what the student asked for.
      const covered = [...listed].every(title => proposed.some(p => p.title.toLowerCase().includes(title) || title.includes(p.title.toLowerCase())));
      if (!covered && tasks.length > 0) {
        for (const task of tasks) {
          if (!proposed.some(p => p.title.toLowerCase().includes(task.title.toLowerCase()))) proposed.push(task);
        }
      }
      return { tasks: proposed, rationale: response.data.rationale.trim().slice(0, 600) };
    } catch (err) {
      if (err instanceof AllModelsFailedError) return null;
      throw err;
    }
  }

  private async generate(input: AgentInput, trace: RequestTrace | undefined, complexity: string, signal?: AbortSignal): Promise<AgentResult> {
    const { lang } = input;
    const entities = input.action.entities;
    const date = entities.date || input.ctx.now.date;

    let tasks: PlanTaskEntity[] = entities.tasks ? entities.tasks.slice() : [];
    if (tasks.length === 0 && input.pending) tasks = planTasks(input.text, date);

    let window = { availableFrom: entities.availableFrom, availableUntil: entities.availableUntil };
    if (!window.availableFrom && !window.availableUntil) window = { ...window, ...availability(input.text) };

    let studyData: any | null = null;
    let derived = false;
    if (tasks.length === 0 && STUDY_WORDS.test(foldAccents(input.text))) {
      const fromStudy = await this.deriveFromStudyData(input);
      if (fromStudy) {
        tasks = fromStudy.tasks;
        studyData = fromStudy.data;
        derived = true;
      }
    }

    if (tasks.length === 0) {
      const question = L(lang,
        'Happy to organise it. What do you need to get done, roughly how long does each thing take, and when are you free?',
        'Avec plaisir. Qu\'as-tu à faire, combien de temps prend chaque chose à peu près, et quand es-tu disponible ?');
      return clarification(AGENT, input, {
        entities: { ...entities, date }, missing: ['tasks'], question,
        legacy: legacyResult('PLANNING', 'Planning', 'CREATE', true, question, { pending: true, missingFields: ['tasks'] })
      });
    }

    // Advanced reasoning only where it earns its cost.
    let rationale = '';
    const needsReasoning = complexity === 'complex' || derived || tasks.length >= 6;
    if (needsReasoning) {
      if (!studyData && STUDY_WORDS.test(foldAccents(input.text))) {
        const tracking = await input.tools.execute('get_study_tracking_data', {}, input.toolCtx);
        if (tracking.ok && tracking.data.has_data) studyData = tracking.data;
      }
      const proposal = await this.proposeWithModel(input, date, tasks, studyData, trace, signal);
      if (proposal) {
        tasks = proposal.tasks;
        rationale = proposal.rationale;
      }
    }

    const result = await input.tools.execute('generate_study_plan', {
      date,
      tasks: tasks.slice(0, 20).map(t => ({
        title: t.title,
        ...(t.durationMinutes ? { duration_minutes: Math.min(720, Math.max(5, t.durationMinutes)) } : {}),
        ...(t.fixedStartTime ? { fixed_start_time: t.fixedStartTime } : {}),
        ...(t.deadlineTime ? { deadline_time: t.deadlineTime } : {}),
        ...(t.priority ? { priority: t.priority } : {})
      })),
      ...(window.availableFrom ? { available_from: window.availableFrom } : {}),
      ...(window.availableUntil ? { available_until: window.availableUntil } : {}),
      ...(REMINDER_WORDS.test(input.text) ? { create_reminders: true } : {})
    }, input.toolCtx);

    if (!result.ok) {
      if (result.error?.code === 'conflict' || result.error?.code === 'invalid_input') {
        const summary = L(lang, `I couldn't build that plan: ${result.error.message}`, `Je n'ai pas pu construire ce plan : ${result.error.message}`);
        return { agent: AGENT, intent: 'generate_plan', outcome: 'failed', toolResults: [result], summary, legacy: legacyResult('PLANNING', 'Planning', 'CREATE', false, summary, { hasConflict: true, followUpText: summary }, result.error.message) };
      }
      const summary = L(lang, 'I couldn\'t save your plan just now.', 'Je n\'ai pas pu enregistrer ton plan pour le moment.');
      return failure(AGENT, 'generate_plan', summary, [result], legacyResult('PLANNING', 'Planning', 'CREATE', false, summary, undefined, result.error?.message));
    }

    const plan: Plan = result.data.plan;
    const lines: string[] = [
      L(lang, `Here's your plan for ${formatDateLabel(plan.date, input.ctx.now.date, lang)}:`, `Voici ton plan pour ${formatDateLabel(plan.date, input.ctx.now.date, lang)} :`),
      timelineText(plan, input)
    ];
    const keptFree: Array<{ title: string; time: string }> = result.data.kept_free_for;
    if (keptFree.length) {
      lines.push(L(lang,
        `I kept ${keptFree.map(k => `${k.time} free for "${k.title}"`).join(', ')}.`,
        `J'ai laissé ${keptFree.map(k => `${k.time} libre pour « ${k.title} »`).join(', ')}.`));
    }
    const unscheduled: Array<{ title: string; reason: string }> = result.data.unscheduled;
    if (unscheduled.length) {
      lines.push(L(lang,
        `I couldn't fit ${unscheduled.map(u => `"${u.title}" (${u.reason})`).join('; ')}.`,
        `Je n'ai pas pu placer ${unscheduled.map(u => `« ${u.title} » (${u.reason})`).join(' ; ')}.`));
    }
    const assumptions: string[] = result.data.assumptions;
    if (assumptions.length && lang === 'en') lines.push(assumptions.join(' '));
    if (derived) {
      lines.push(L(lang,
        'I built it from your Study Tracking records, giving the most time to the subjects where your confidence is lowest.',
        'Je l\'ai construit à partir de ton Suivi d\'études, en donnant le plus de temps aux matières où ta confiance est la plus faible.'));
    }
    if (rationale) lines.push(rationale);
    if (result.data.replaced_existing) {
      lines.push(L(lang, 'This replaces the plan you already had for that day.', 'Il remplace le plan que tu avais déjà pour ce jour-là.'));
    }
    if (result.data.reminders_created) {
      lines.push(L(lang, 'I also set a reminder for each block.', 'J\'ai aussi créé un rappel pour chaque bloc.'));
    } else {
      lines.push(L(lang, 'Want me to adjust anything, or set reminders for these blocks?', 'Tu veux que j\'ajuste quelque chose, ou que je crée des rappels pour ces blocs ?'));
    }

    const summary = lines.join(input.channel === 'voice' ? ' ' : '\n\n').replace(/\n\n(- )/g, '\n$1');
    return {
      agent: AGENT, intent: 'generate_plan', outcome: 'completed', toolResults: [result], summary,
      facts: {
        date: plan.date,
        blocks: (plan.timeline || []).map(b => ({ time: b.time, title: b.title })),
        unscheduled, kept_free_for: keptFree, derived_from_study_tracking: derived, replaced_existing: result.data.replaced_existing
      },
      legacy: legacyResult('PLANNING', 'Planning', 'CREATE', true, summary, { plan, timeline: plan.timeline, date: plan.date })
    };
  }

  private async retrieve(input: AgentInput): Promise<AgentResult> {
    const { lang } = input;
    const date = input.action.entities.date;
    // With no date given, "my plan" / "that schedule" is the plan this conversation last handled.
    const lastId = input.ctx.state.last_refs.plan?.id;
    const lastStillExists = lastId ? dbService.getPlans(input.userId).some(p => p.id === lastId) : false;
    const result = await input.tools.execute('get_study_plan', {
      ...(date ? { date } : lastStillExists ? { plan_id: lastId } : {})
    }, input.toolCtx);
    if (!result.ok) {
      return failure(AGENT, 'retrieve_plan', L(lang, 'I couldn\'t read your plans just now.', 'Je n\'ai pas pu lire tes plans pour le moment.'), [result]);
    }
    const plan: Plan | null = result.data.plan;
    let summary: string;
    if (!plan) {
      summary = date
        ? L(lang, `You don't have a saved plan for ${formatDateLabel(date, input.ctx.now.date, lang)}. Want me to build one?`,
            `Tu n'as pas de plan enregistré pour ${formatDateLabel(date, input.ctx.now.date, lang)}. Tu veux que j'en construise un ?`)
        : L(lang, 'You don\'t have any saved plan yet. Tell me what you need to get done and I\'ll organise it.',
            'Tu n\'as pas encore de plan enregistré. Dis-moi ce que tu as à faire et je l\'organise.');
    } else if (input.action.entities.query === 'explain' || EXPLAIN_WORDS.test(input.text)) {
      // "Why did you suggest that schedule?" is answered from the reasons stored with the
      // plan when it was built. No new plan is generated.
      const reasons: string[] = Array.isArray((plan as any).rationale) ? (plan as any).rationale : [];
      const head = L(lang,
        `Here's the reasoning behind your plan for ${formatDateLabel(plan.date, input.ctx.now.date, lang)}:`,
        `Voici le raisonnement derrière ton plan pour ${formatDateLabel(plan.date, input.ctx.now.date, lang)} :`);
      const body = reasons.length
        ? reasons.map(r => input.channel === 'voice' ? r : `- ${r}`).join(input.channel === 'voice' ? ' ' : '\n')
        : L(lang, 'It follows the order and durations you gave me, around the events already in your calendar.',
            'Il suit l\'ordre et les durées que tu m\'as donnés, autour des événements déjà dans ton agenda.');
      summary = `${head}${input.channel === 'voice' ? ' ' : '\n'}${body}`;
      return {
        agent: AGENT, intent: 'retrieve_plan', outcome: 'answered', toolResults: [result], summary,
        facts: { date: plan.date, reasons, blocks: (plan.timeline || []).map(b => ({ time: b.time, title: b.title })), question: input.text },
        synthesize: true,
        legacy: legacyResult('PLANNING', 'Planning', 'READ', true, summary, plan)
      };
    } else {
      summary = L(lang, `Your plan for ${formatDateLabel(plan.date, input.ctx.now.date, lang)}:`, `Ton plan pour ${formatDateLabel(plan.date, input.ctx.now.date, lang)} :`)
        + (input.channel === 'voice' ? ' ' : '\n') + timelineText(plan, input);
    }
    return {
      agent: AGENT, intent: 'retrieve_plan', outcome: 'answered', toolResults: [result], summary,
      facts: plan ? { date: plan.date, blocks: (plan.timeline || []).map(b => ({ time: b.time, title: b.title })) } : { plan: null },
      legacy: legacyResult('PLANNING', 'Planning', 'READ', true, summary, plan)
    };
  }

  private async update(input: AgentInput): Promise<AgentResult> {
    const { lang } = input;
    const entities = input.action.entities;
    const plans = dbService.getPlans(input.userId);
    const lastId = input.ctx.state.last_refs.plan?.id;
    const plan = (entities.date ? plans.find(p => p.date === entities.date) : undefined)
      || (lastId ? plans.find(p => p.id === lastId) : undefined)
      || plans.filter(p => p.date >= input.ctx.now.date).sort((a, b) => a.date.localeCompare(b.date))[0];

    if (!plan) {
      const summary = L(lang, 'You don\'t have a saved plan to change yet. Tell me what you need to get done and I\'ll build one.',
        'Tu n\'as pas encore de plan à modifier. Dis-moi ce que tu as à faire et j\'en construis un.');
      return { agent: AGENT, intent: 'update_plan', outcome: 'not_found', toolResults: [], summary };
    }

    const change: Record<string, unknown> = {};
    if (entities.targetTitle && REMOVE_WORDS.test(input.text)) {
      change.remove = [entities.targetTitle];
    } else if (entities.targetTitle && entities.time) {
      change.move = [{ title: entities.targetTitle, start_time: entities.time }];
    }
    if (entities.tasks && entities.tasks.length > 0) {
      change.add = entities.tasks.map(t => ({
        title: t.title,
        ...(t.durationMinutes ? { duration_minutes: t.durationMinutes } : {}),
        ...(t.fixedStartTime ? { fixed_start_time: t.fixedStartTime } : {}),
        ...(t.priority ? { priority: t.priority } : {})
      }));
    }

    // Relative edits by position: "make the second activity shorter…".
    const workBlocks = (plan.timeline || []).filter(b => !/break|pause/i.test(b.title)).length;
    const resize = parseResizeRequests(input.text)
      .map(r => ({ index: r.index === -1 ? workBlocks : r.index, delta_minutes: r.delta_minutes }))
      .filter(r => r.index >= 1);
    if (resize.length > 0) change.resize = resize;

    if (Object.keys(change).length === 0) {
      return clarification(AGENT, input, {
        missing: ['change'], targetId: plan.id,
        question: L(lang,
          `What should I change in your plan for ${formatDateLabel(plan.date, input.ctx.now.date, lang)}? You can move a block, remove one, or add a task.`,
          `Que dois-je changer dans ton plan pour ${formatDateLabel(plan.date, input.ctx.now.date, lang)} ? Tu peux déplacer un bloc, en retirer un, ou ajouter une tâche.`)
      });
    }

    const result = await input.tools.execute('update_study_plan', { plan_id: plan.id, ...change }, input.toolCtx);
    if (!result.ok) {
      const summary = L(lang, `I couldn't change the plan: ${result.error?.message}`, `Je n'ai pas pu modifier le plan : ${result.error?.message}`);
      return failure(AGENT, 'update_plan', summary, [result], legacyResult('PLANNING', 'Planning', 'UPDATE', false, summary, undefined, result.error?.message));
    }

    const updated: Plan = result.data.plan;
    const notApplied: Array<{ title: string; reason: string }> = result.data.not_applied;
    const lines = [
      L(lang, `Plan updated for ${formatDateLabel(updated.date, input.ctx.now.date, lang)}:`, `Plan mis à jour pour ${formatDateLabel(updated.date, input.ctx.now.date, lang)} :`),
      timelineText(updated, input)
    ];
    if (notApplied.length) {
      lines.push(L(lang,
        `I couldn't apply: ${notApplied.map(n => `"${n.title}" (${n.reason})`).join('; ')}.`,
        `Je n'ai pas pu appliquer : ${notApplied.map(n => `« ${n.title} » (${n.reason})`).join(' ; ')}.`));
    }
    const summary = lines.join(input.channel === 'voice' ? ' ' : '\n');
    return {
      agent: AGENT, intent: 'update_plan', outcome: 'completed', toolResults: [result], summary,
      facts: { date: updated.date, changes: result.data.changes, not_applied: notApplied, blocks: (updated.timeline || []).map(b => ({ time: b.time, title: b.title })) },
      legacy: legacyResult('PLANNING', 'Planning', 'UPDATE', true, summary, { plan: updated })
    };
  }
}
