import { addDays } from '../utils/timezone.js';

/**
 * Language helpers for deterministic (template) replies. Templates exist in English and
 * French — the two languages the product supports end to end. Any other language is
 * phrased by a model from the same verified facts.
 */

export type TemplateLang = 'en' | 'fr';

const FRENCH_MARKERS = new Set([
  'je', 'tu', 'il', 'elle', 'nous', 'vous', 'ils', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes', 'le', 'la', 'les', 'un', 'une',
  'des', 'du', 'est', 'sont', 'suis', 'ai', 'as', 'avez', 'pour', 'avec', 'dans', 'sur', 'que', 'qui', 'quoi', 'quel',
  'quelle', 'quand', 'comment', 'pourquoi', 'oui', 'non', 'merci', 'bonjour', 'salut', 'bonsoir', 'demain', 'aujourd',
  'hui', 'rappelle', 'rappel', 'moi', 'toi', 'faut', 'dois', 'veux', 'peux', 'peut', 'et', 'ou', 'mais', 'donc', 'ce',
  'cette', 'ces', 'ça', 'cela', 'très', 'bien', 'aussi', 'pas', 'ne', 'au', 'aux', 'de', 'à', 'svp', 'stp', 'plaît',
  'événement', 'evenement', 'examen', 'cours', 'réviser', 'reviser', 'heures', 'heure', 'soir', 'matin', 'vendredi',
  'lundi', 'mardi', 'mercredi', 'jeudi', 'samedi', 'dimanche', 'enregistre', 'supprime', 'ajoute', 'retiens'
]);

const ENGLISH_MARKERS = new Set([
  'the', 'and', 'you', 'my', 'me', 'is', 'are', 'to', 'for', 'of', 'in', 'on', 'at', 'what', 'when', 'how', 'why',
  'have', 'has', 'do', 'does', 'can', 'will', 'would', 'should', 'this', 'that', 'it', 'with', 'yes', 'no', 'please',
  'thanks', 'thank', 'hello', 'hi', 'hey', 'tomorrow', 'today', 'remind', 'reminder', 'event', 'need', 'want', 'am'
]);

/** Best-effort language guess used only when no model classification is available. */
export function detectLanguage(text: string): string {
  const raw = (text || '').trim();
  if (!raw) return 'en';
  // Mostly non-Latin script: leave phrasing to a model.
  const letters = raw.replace(/[^\p{L}]/gu, '');
  const latin = letters.replace(/[^\p{Script=Latin}]/gu, '');
  if (letters.length > 0 && latin.length / letters.length < 0.6) return 'und';

  const words = raw.toLowerCase().split(/[^\p{L}']+/u).filter(Boolean);
  let french = 0;
  let english = 0;
  for (const word of words) {
    const bare = word.replace(/^(?:l|d|j|m|t|s|n|c|qu)'/, '');
    if (FRENCH_MARKERS.has(word) || FRENCH_MARKERS.has(bare)) french++;
    if (ENGLISH_MARKERS.has(word)) english++;
  }
  if (/[éèêëàâùûçôîïœ]/i.test(raw)) french += 1;
  if (french > english && french >= 1) return 'fr';
  return 'en';
}

/** Language used for template text. Anything that is not French falls back to English. */
export function templateLang(code: string | undefined): TemplateLang {
  return (code || '').toLowerCase().startsWith('fr') ? 'fr' : 'en';
}

/** True when deterministic templates can answer in the student's language. */
export function hasTemplatesFor(code: string | undefined): boolean {
  const lower = (code || 'en').toLowerCase();
  return lower.startsWith('en') || lower.startsWith('fr');
}

export function formatDateLabel(date: string, today: string, lang: TemplateLang): string {
  const match = date.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return date;
  const value = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  const sameYear = match[1] === today.slice(0, 4);
  const long = new Intl.DateTimeFormat(lang === 'fr' ? 'fr-FR' : 'en-US', {
    weekday: 'long', month: 'long', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'UTC'
  }).format(value);
  if (date === today) return lang === 'fr' ? `aujourd'hui (${long})` : `today (${long})`;
  if (date === addDays(today, 1)) return lang === 'fr' ? `demain (${long})` : `tomorrow (${long})`;
  return long;
}

export function formatTimeLabel(time: string, lang: TemplateLang): string {
  const match = (time || '').match(/^(\d{1,2}):(\d{2})/);
  if (!match) return time;
  const hours = Number(match[1]);
  const minutes = match[2];
  if (lang === 'fr') return `${hours}h${minutes}`;
  const suffix = hours >= 12 ? 'PM' : 'AM';
  const twelve = hours % 12 === 0 ? 12 : hours % 12;
  return minutes === '00' ? `${twelve} ${suffix}` : `${twelve}:${minutes} ${suffix}`;
}

export function formatOffsetLabel(minutes: number, lang: TemplateLang): string {
  if (minutes <= 0) return lang === 'fr' ? 'à l\'heure prévue' : 'at the time';
  const unit = (n: number, en: string, fr: string) => lang === 'fr'
    ? `${n} ${fr}${n > 1 && !fr.endsWith('s') ? 's' : ''}`
    : `${n} ${en}${n > 1 ? 's' : ''}`;
  let label: string;
  if (minutes % 10080 === 0) label = unit(minutes / 10080, 'week', 'semaine');
  else if (minutes % 1440 === 0) label = unit(minutes / 1440, 'day', 'jour');
  else if (minutes % 60 === 0) label = unit(minutes / 60, 'hour', 'heure');
  else label = unit(minutes, 'minute', 'minute');
  return lang === 'fr' ? `${label} avant` : `${label} before`;
}

export function joinList(items: string[], lang: TemplateLang): string {
  if (items.length <= 1) return items.join('');
  const and = lang === 'fr' ? ' et ' : ' and ';
  return items.slice(0, -1).join(', ') + and + items[items.length - 1];
}
