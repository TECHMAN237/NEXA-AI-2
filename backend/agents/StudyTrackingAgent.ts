import type { AgentResult } from '../orchestration/types.js';
import { formatDateLabel, joinList } from './language.js';
import { AgentInput, L, failure, legacyResult } from './shared.js';

/**
 * Study Tracking Agent — read-only analysis of what the student recorded in the Study
 * Tracking space. Every statement it produces is derived from those records; when nothing
 * is recorded it says so instead of filling the gap.
 */

const AGENT = 'study_tracking' as const;

export const studyTrackingAgent = {
  name: AGENT,
  async handle(input: AgentInput): Promise<AgentResult> {
    const { lang } = input;
    const result = await input.tools.execute('get_study_tracking_data', {}, input.toolCtx);
    if (!result.ok) {
      return failure(AGENT, 'study_tracking_query',
        L(lang, 'I couldn\'t read your study tracking data just now.', 'Je n\'ai pas pu lire ton suivi d\'études pour le moment.'), [result]);
    }

    const data = result.data as {
      has_data: boolean;
      subjects: Array<{ name: string; confidence: number }>;
      weak_subjects: Array<{ name: string; confidence: number }>;
      upcoming: Array<{ label: string; date: string; days_left: number }>;
      hours_per_day: number | null;
      preferred_window: string | null;
    };

    if (!data.has_data) {
      const summary = L(lang,
        'You haven\'t recorded any subjects or exam dates in Study Tracking yet. Add them there and I\'ll be able to analyse your progress and build study plans around them.',
        'Tu n\'as encore enregistré aucune matière ni date d\'examen dans le Suivi d\'études. Ajoute-les et je pourrai analyser ta progression et construire tes plans de révision.');
      return {
        agent: AGENT, intent: 'study_tracking_query', outcome: 'answered', toolResults: [result], summary,
        facts: { has_data: false },
        legacy: legacyResult('STUDY_TRACKING', 'StudyTracking', 'READ', true, summary, data)
      };
    }

    const parts: string[] = [];
    for (const item of data.upcoming.slice(0, 3)) {
      const label = item.label === 'Exams' ? L(lang, 'Your exams', 'Tes examens')
        : item.label === 'Continuous assessment' ? L(lang, 'Your continuous assessment', 'Ton contrôle continu')
        : item.label;
      const inDays = item.days_left === 0 ? L(lang, 'today', 'aujourd\'hui')
        : L(lang, `in ${item.days_left} day${item.days_left > 1 ? 's' : ''}`, `dans ${item.days_left} jour${item.days_left > 1 ? 's' : ''}`);
      parts.push(L(lang,
        `${label}: ${formatDateLabel(item.date, input.ctx.now.date, lang)} (${inDays}).`,
        `${label} : ${formatDateLabel(item.date, input.ctx.now.date, lang)} (${inDays}).`));
    }
    if (data.subjects.length > 0) {
      const listed = data.subjects.slice().sort((a, b) => a.confidence - b.confidence).map(s => `${s.name} (${s.confidence}%)`);
      parts.push(L(lang, `Subjects and confidence: ${joinList(listed, 'en')}.`, `Matières et niveau de confiance : ${joinList(listed, 'fr')}.`));
    }
    if (data.weak_subjects.length > 0) {
      const weakest = data.weak_subjects.slice(0, 3).map(s => s.name);
      parts.push(L(lang,
        `Based on those levels, ${joinList(weakest, 'en')} need${weakest.length === 1 ? 's' : ''} the most attention.`,
        `D'après ces niveaux, ${joinList(weakest, 'fr')} demande${weakest.length === 1 ? '' : 'nt'} le plus d'attention.`));
    }

    const summary = parts.join(input.channel === 'voice' ? ' ' : '\n');
    return {
      agent: AGENT, intent: 'study_tracking_query', outcome: 'answered', toolResults: [result], summary,
      facts: { ...data, question: input.text },
      synthesize: true,
      legacy: legacyResult('STUDY_TRACKING', 'StudyTracking', 'READ', true, summary, data)
    };
  }
};
