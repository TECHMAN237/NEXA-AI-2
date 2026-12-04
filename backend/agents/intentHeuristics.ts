import type { ConversationState, IntentEntities, IntentName, IntentResult, PlanTaskEntity } from '../orchestration/types.js';
import { extractEventParams, extractExplicitDateFromText, extractReminderParams } from '../utils/reminderParser.js';
import { extractDurationFromText, extractTimeFromText } from '../utils/timeUtils.js';
import { extractVaultContent } from '../server/contextualNormalizer.js';
import { DailyScheduleEngine } from '../services/DailyScheduleEngine.js';
import { isClockTime, ZonedNow } from '../utils/timezone.js';
import { detectLanguage } from './language.js';

/**
 * Deterministic intent heuristics (English + French).
 *
 * Three jobs, all conservative by construction:
 *
 *  1. TRIAGE   `mayNeedClassification` — decides whether a message could possibly concern an
 *              application feature. A "no" skips the classifier call and goes straight to
 *              conversation. Erring here can only ever fail to act, never act wrongly.
 *
 *  2. VETO     `hasExplicitRequestMarker` — a model may only trigger a record change if the
 *              message actually reads as a request. A statement such as "I have to study
 *              tomorrow" has no request marker, so it cannot create anything, whatever a
 *              model says. Erring here costs one confirmation question.
 *
 *  3. FALLBACK `heuristicClassify` — when no model is reachable, recognises only explicit
 *              command grammar ("remind me to…", "register…", "vault: …"). Mentions of
 *              activities, dates or times alone are never treated as commands.
 */

// --------------------------------------------------------------------------------------
// Affirmation / negation (answers to a pending offer or confirmation)
// --------------------------------------------------------------------------------------

const AFFIRMATION = /^(?:yes|yeah|yep|yup|ya|sure|ok|okay|okey|k|please do|do it|go ahead|go for it|yes please|yes do it|of course|absolutely|definitely|correct|right|exactly|that'?s right|that is right|sounds good|perfect|please|alright|oui|ouais|ouai|d'?accord|dacc|vas[- ]y|allez|bien s[uû]r|s'?il te pla[iî]t|s'?il vous pla[iî]t|stp|svp|ok merci|oui merci|oui s'?il te pla[iî]t|yes thanks|yes thank you|ok thanks)[\s.!,]*$/i;
const NEGATION = /^(?:no|nope|nah|no thanks|no thank you|not now|not really|never ?mind|cancel|cancel that|cancel it|forget it|forget that|don'?t|do not|stop|skip it|leave it|non|non merci|pas maintenant|pas vraiment|laisse tomber|laisse|annule|oublie)[\s.!,]*$/i;

export function isAffirmation(text: string): boolean {
  return AFFIRMATION.test(text.trim());
}

export function isNegation(text: string): boolean {
  return NEGATION.test(text.trim());
}

// --------------------------------------------------------------------------------------
// Triage
// --------------------------------------------------------------------------------------

// Distinctive verbs and domain nouns only. Everyday verbs ("make", "set", "add", "change")
// are deliberately absent: a real request using them also names what it is about
// ("set a reminder", "add an event"), and a bare follow-up ("move it to 7") is caught by
// the follow-up rule below. This keeps ordinary conversation off the classifier.
const ACTION_SIGNAL = new RegExp([
  // verbs
  'remind', 'reminder', 'rappel', 'rappelle', 'schedul', 'register', 'enregistr', 'inscri', 'delete', 'remov',
  'cancel', 'eras', 'supprim', 'annul', 'effac', 'reschedul', 'postpon', 'd[ée]plac', 'd[ée]cal',
  'organi[sz]', 'plan', 'arrang', 'save', 'store', 'remember', 'retien', 'souvien', 'm[ée]moris',
  'forget', 'oubli', 'instead', 'actually', 'plut[oô]t',
  // domain nouns
  'event', '[ée]v[ée]nement', 'meeting', 'r[ée]union', 'appointment', 'rendez', 'conference', 'vault', 'volt', 'coffre',
  'timetable', 'emploi du temps', 'exam', 'subject', 'mati[èe]re', 'course', 'cours', 'assessment', 'deadline',
  'calendar', 'calendrier', 'agenda', 'alarm', 'notif'
].map(part => `\\b${part}`).join('|'), 'i');

/**
 * False only when the message cannot concern an application feature and nothing is pending.
 * Used to skip the classification call for plain conversation.
 */
export function mayNeedClassification(text: string, state: ConversationState, language: string): boolean {
  if (state.pending) return true;
  // Xena just offered to do something: the reply ("yes, but start with maths") can only be
  // understood in that light, whatever words it uses.
  if (state.open_question?.type === 'offer') return true;
  if (language !== 'en' && language !== 'fr') return true; // heuristics only cover EN/FR
  if (ACTION_SIGNAL.test(text)) return true;
  // A follow-up about the plan just discussed ("make the second activity shorter", "why that order?").
  if (state.last_kind === 'plan' && /\b(?:activity|activities|task|block|session|first|second|third|last|shorter|longer|more time|less time|why|explain|activit[ée]|t[âa]che|bloc|premi[èe]re?|deuxi[èe]me|pourquoi)\b/i.test(text)) {
    return true;
  }
  // A bare follow-up to something Xena just handled ("at 7 instead", "and Friday too").
  if (state.last_kind && text.trim().split(/\s+/).length <= 8 &&
      (extractTimeFromText(text) || extractExplicitDateFromText(text).isExplicit)) {
    return true;
  }
  return false;
}

// --------------------------------------------------------------------------------------
// Explicit request detection (veto)
// --------------------------------------------------------------------------------------

const ACTION_VERBS_EN = 'remind|set|create|add|make|schedule|register|save|store|keep|remember|note|record|put|book|log|delete|remove|cancel|erase|clear|drop|forget|move|change|reschedule|postpone|push|shift|update|modify|edit|rename|organi[sz]e|plan|arrange|generate|build|prepare|draw up|notify|alert|wake';
const ACTION_VERBS_FR = 'rappelle|rappelez|cr[ée]e|cr[ée]ez|cr[ée]er|ajoute|ajoutez|ajouter|enregistre|enregistrez|enregistrer|inscris|note|notez|noter|sauvegarde|garde|gardez|retiens|retenez|m[ée]morise|mets|mettez|supprime|supprimez|supprimer|annule|annulez|annuler|efface|effacez|enl[èe]ve|oublie|d[ée]place|d[ée]cale|reporte|change|changez|changer|modifie|modifiez|modifier|renomme|organise|organisez|organiser|planifie|planifiez|planifier|g[ée]n[èe]re|pr[ée]pare|pr[ée]viens|programme';

const REQUEST_PATTERNS: RegExp[] = [
  // Imperative at the start (optionally addressed / softened)
  new RegExp(`^(?:(?:hey|hi|hello|ok|okay|so|and|then|also|now|xena|dear xena|please|kindly|bonjour|salut|alors|et|puis|aussi)[\\s,!.]+)*(?:${ACTION_VERBS_EN}|${ACTION_VERBS_FR})\\b`, 'i'),
  // Polite / indirect requests
  new RegExp(`\\b(?:can|could|would|will|may|might)\\s+you\\b[^.?!]*\\b(?:${ACTION_VERBS_EN})\\b`, 'i'),
  new RegExp(`\\bi(?:'d| would)?\\s+(?:want|like|need)\\s+you\\s+to\\b`, 'i'),
  new RegExp(`\\b(?:help me|let'?s|you should|you can|you may|go ahead and)\\s+(?:to\\s+)?(?:${ACTION_VERBS_EN})\\b`, 'i'),
  new RegExp(`\\bi(?:'d| would)?\\s+(?:want|like|need)\\s+to\\s+(?:set|create|add|make|schedule|register|save|store|delete|remove|cancel|move|change|reschedule|update)\\s+(?:up\\s+)?(?:a|an|another|my|the|this|that|it)\\b`, 'i'),
  new RegExp(`\\b(?:peux|pourrais|peut|pourriez|pouvez|veux|voudrais)[- ](?:tu|vous)\\b[^.?!]*\\b(?:${ACTION_VERBS_FR}|rappeler|cr[ée]er|ajouter|enregistrer|noter|supprimer|annuler|d[ée]placer|changer|modifier|organiser|planifier|retenir|garder)\\b`, 'i'),
  new RegExp(`\\b(?:tu peux|vous pouvez|je veux que tu|j'aimerais que tu|je voudrais que tu|il faut que tu|aide[- ]moi [àa])\\b`, 'i'),
  // Unmistakable command phrases anywhere in the sentence
  /\b(?:remind me|set (?:up )?(?:a|an|another|my) (?:reminder|alarm)|don'?t let me forget|rappelle[- ]moi|fais[- ]moi penser|pr[ée]viens[- ]moi)\b/i,
  /\b(?:in|to|into)\s+(?:my\s+|the\s+)?vault\b/i,
  /^\s*(?:vault|volt|coffre)\s*[:,\-]/i,
  /\bdans\s+(?:mon|le)\s+(?:coffre|vault)\b/i,
  // Noun-phrase commands: "Reminder: call dad at 4", "New event Friday 3pm"
  /^\s*(?:new\s+|a\s+|another\s+|nouveau\s+|nouvel\s+|un\s+)?(?:reminder|event|rappel|[ée]v[ée]nement|alarm)\s*[:\-–]/i,
  // Corrections of something just done
  /^\s*(?:actually|no[, ]|wait|sorry|oops|correction|en fait|finalement|non[, ]|pardon|attends)\b/i,
  /\b(?:make (?:that|it)|change (?:that|it)|move (?:that|it)|instead|rather|plut[oô]t|[àa] la place)\b/i,
  // Plain politeness attached to an instruction
  /\b(?:please|s'?il te pla[iî]t|s'?il vous pla[iî]t|stp|svp)\b/i
];

/** True when the message is phrased as a request/instruction to Xena. */
export function hasExplicitRequestMarker(text: string): boolean {
  const trimmed = text.trim();
  return REQUEST_PATTERNS.some(pattern => pattern.test(trimmed));
}

// --------------------------------------------------------------------------------------
// Entity helpers
// --------------------------------------------------------------------------------------

const NUMBER_WORDS: Record<string, number> = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, ten: 10, fifteen: 15, twenty: 20, thirty: 30,
  un: 1, une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, dix: 10, quinze: 15, vingt: 20, trente: 30
};

/** "30 minutes before", "an hour before and a day before", "2 jours avant" -> [30], [60, 1440], [2880] */
export function extractNotificationOffsets(text: string): number[] {
  const offsets: number[] = [];
  const pattern = /(\d+|an?|one|two|three|four|five|six|seven|ten|fifteen|twenty|thirty|une?|deux|trois|quatre|cinq|dix|quinze|vingt|trente)\s*(minutes?|mins?|hours?|hrs?|heures?|days?|jours?|weeks?|semaines?)\s*(?:before|earlier|ahead|in advance|beforehand|prior|avant|[àa] l'avance)/gi;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1].toLowerCase();
    const amount = /^\d+$/.test(raw) ? Number(raw) : NUMBER_WORDS[raw];
    if (!amount) continue;
    const unit = match[2].toLowerCase();
    const factor = /^(min)/.test(unit) ? 1 : /^(h)/.test(unit) ? 60 : /^(day|jour)/.test(unit) ? 1440 : 10080;
    offsets.push(amount * factor);
  }
  if (/\b(?:the day before|la veille)\b/i.test(text)) offsets.push(1440);
  return [...new Set(offsets)];
}

const SPOKEN_HOURS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  une: 1, deux: 2, trois: 3, quatre: 4, cinq: 5, sept: 7, huit: 8, neuf: 9, dix: 10, onze: 11, douze: 12
};
const HOUR_WORD = Object.keys(SPOKEN_HOURS).join('|');
const DAY_PART = "o'?clock|in the (?:morning|afternoon|evening)|this (?:morning|afternoon|evening)|at night|tonight|a\\.?m\\.?|p\\.?m\\.?|heures?|du (?:matin|soir)|de l'apr[èe]s[- ]midi";

/**
 * Rewrites spoken clock times into digits so the time parser can read them:
 * "at nine in the morning" -> "at 9 in the morning", "half past six pm" -> "6:30 pm".
 * Speech-to-text usually emits digits already; this covers the cases where it does not.
 */
export function spokenTimeToDigits(text: string): string {
  const hour = (word: string) => SPOKEN_HOURS[word.toLowerCase()];
  return text
    .replace(new RegExp(`\\bhalf past (${HOUR_WORD}|\\d{1,2})\\b`, 'gi'), (_, h) => `${hour(h) ?? h}:30`)
    .replace(new RegExp(`\\b(?:a )?quarter past (${HOUR_WORD}|\\d{1,2})\\b`, 'gi'), (_, h) => `${hour(h) ?? h}:15`)
    .replace(new RegExp(`\\b(?:a )?quarter to (${HOUR_WORD}|\\d{1,2})\\b`, 'gi'), (_, h) => {
      const value = Number(hour(h) ?? h);
      return `${value === 1 ? 12 : value - 1}:45`;
    })
    // "nine in the morning" -> "9 in the morning" (but not the minutes word of "six ten pm").
    .replace(new RegExp(`(?<!\\b(?:${HOUR_WORD})\\s)\\b(${HOUR_WORD})(\\s+)(${DAY_PART})`, 'gi'), (_, h, space, part) => `${hour(h)}${space}${part}`)
    // "at nine" -> "at 9" (but leave "at six thirty pm" to the parser's own spoken-time rule).
    .replace(new RegExp(`\\b(at|by|around|until|till|à|vers)\\s+(${HOUR_WORD})\\b(?!\\s+(?:thirty|fifteen|twenty|forty|fifty|ten|five|o'))`, 'gi'), (_, prep, h) => `${prep} ${hour(h)}`);
}

/** "tomorrow morning", "ce soir" -> the part of the day, when no clock time was given. */
export function detectDayPart(text: string): IntentEntities['dayPart'] | undefined {
  if (/\b(?:morning|matin|matin[ée]e)\b/i.test(text)) return 'morning';
  if (/\b(?:afternoon|apr[èe]s[- ]midi)\b/i.test(text)) return 'afternoon';
  if (/\b(?:evening|soir|soir[ée]e)\b/i.test(text)) return 'evening';
  if (/\b(?:tonight|night|nuit)\b/i.test(text)) return 'night';
  return undefined;
}

function timeEntity(rawText: string): Pick<IntentEntities, 'time' | 'timeExpression' | 'ambiguousHour' | 'dayPart'> {
  const text = spokenTimeToDigits(rawText);
  // "around 10", "about 9", "vers 18h" are still a time.
  const extracted = extractTimeFromText(text.replace(/\b(?:around|about|approximately|roughly|circa|vers|environ)\s+(?=\d)/gi, 'at '));
  const dayPart = detectDayPart(text);
  if (!extracted) return dayPart ? { dayPart } : {};
  if (extracted.startsWith('AMBIGUOUS')) {
    const hour = Number.parseInt(extracted.split(':')[1], 10);
    return Number.isFinite(hour) ? { ambiguousHour: hour, ...(dayPart ? { dayPart } : {}) } : {};
  }
  return isClockTime(extracted) ? { time: extracted.slice(0, 5) } : {};
}

const CORRECTION_MARKER = /(?:\s*(?:\.{2,}|…|,|;|—|–|-)\s*|\s+)(?:actually(?:,)? no|no(?:,)? wait|wait(?:,)? no|no(?:,)? actually|actually|i mean|i meant|sorry|scratch that|or rather|rather|make that|non(?:,)? en fait|en fait non|enfin non|non plut[oô]t|plut[oô]t|je veux dire|pardon)\b[,\s]*/i;
const DATE_WORDS = /\b(?:(?:next|this|on)\s+)?(?:today|tomorrow|tonight|the day after tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|demain|aujourd'hui|apr[èe]s[- ]demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/gi;
const TIME_WORDS = /\b(?:at|around|about|vers|à)\s+\d{1,2}(?::\d{2}|h\d{0,2})?\s*(?:am|pm|a\.m\.|p\.m\.)?(?:\s+(?:in the|this|at)\s+(?:morning|afternoon|evening|night))?/gi;

/**
 * Resolves a correction made inside one utterance, as people do when speaking:
 *   "Remind me tomorrow… actually no, Friday at around 10 in the morning, to call my supervisor"
 *   -> "Remind me Friday at around 10 in the morning, to call my supervisor"
 * The value given BEFORE the correction is dropped when the same kind of value (a day, a
 * time) is given again after it. A correction at the very start of a message refers to the
 * previous turn and is left untouched.
 */
export function resolveSelfCorrection(text: string): string {
  const match = CORRECTION_MARKER.exec(text);
  if (!match || match.index < 8) return text;
  const before = text.slice(0, match.index);
  const after = text.slice(match.index + match[0].length);
  if (after.trim().length < 2) return text;

  let kept = before;
  const hasDateAfter = extractExplicitDateFromText(after).isExplicit;
  const hasTimeAfter = Boolean(extractTimeFromText(spokenTimeToDigits(after).replace(/\b(?:around|about|vers|environ)\s+(?=\d)/gi, 'at ')));
  if (!hasDateAfter && !hasTimeAfter) return text;
  if (hasDateAfter) kept = kept.replace(DATE_WORDS, ' ');
  if (hasTimeAfter) kept = kept.replace(TIME_WORDS, ' ');
  if (kept === before) return text;
  return `${kept.replace(/\s+/g, ' ').replace(/[\s,.;…-]+$/, '')} ${after}`.trim();
}

function dateEntity(text: string, now: ZonedNow): Pick<IntentEntities, 'date' | 'dateExpression'> {
  const info = extractExplicitDateFromText(text, now.wallClock);
  return info.isExplicit && info.date ? { date: info.date, dateExpression: info.matchedText } : {};
}

const OFFER_IN_REPLY = /\b(?:do you want (?:me|us) to|would you like (?:me|us) to|want me to|shall (?:i|we)|should (?:i|we) (?:go ahead|set|create|add|save|schedule|register|organi[sz]e|plan|put)|i can (?:set|create|add|save|schedule|register|organi[sz]e|plan)[^.?!]*\bif you(?:'d)? like|veux[- ]tu que (?:je|nous|l'on|on)|tu veux que (?:je|nous|on)|voulez[- ]vous que je|souhaites[- ]tu que je|je peux (?:te |vous )?(?:cr[ée]er|ajouter|enregistrer|organiser|planifier)[^.?!]*\bsi tu veux)\b[^?]*\?/i;

/**
 * Finds an offer to act in a reply Xena gave in conversation ("Do you want me to set a
 * reminder for that?"). Returns the offering sentence, or null.
 */
export function detectOfferInReply(reply: string): string | null {
  const match = reply.match(OFFER_IN_REPLY);
  if (!match) return null;
  const start = Math.max(reply.lastIndexOf('.', match.index!), reply.lastIndexOf('\n', match.index!), reply.lastIndexOf('!', match.index!)) + 1;
  return reply.slice(start, match.index! + match[0].length).trim().slice(0, 240);
}

/** "Yes", "yes, but…", "ok do it", "oui, mais…" — an acceptance, possibly with changes. */
export function startsWithAffirmation(text: string): boolean {
  return /^\s*(?:yes|yeah|yep|yup|sure|ok|okay|alright|please do|go ahead|do it|absolutely|definitely|of course|sounds good|perfect|let'?s do (?:it|that)|oui|ouais|d'?accord|vas[- ]y|bien s[uû]r|allons[- ]y|parfait)\b/i.test(text);
}

const NON_TITLE_WORDS = new Set([
  'about', 'me', 'anything', 'stuff', 'things', 'some', 'any', 'remind', 'reminder',
  'between', 'from', 'until', 'till', 'then', 'also', 'entre', 'jusqu', 'puis', 'et', 'ou', 'or',
  'on', 'at', 'for', 'in', 'to', 'of', 'the', 'a', 'an', 'my', 'this', 'that', 'it', 'is', 'and', 'with', 'next',
  'today', 'tomorrow', 'tonight', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november',
  'december', 'morning', 'afternoon', 'evening', 'night', 'week', 'weekend', 'month', 'day',
  'event', 'events', 'reminder', 'reminders', 'meeting', 'appointment', 'something', 'thing', 'one',
  'le', 'la', 'les', 'un', 'une', 'mon', 'ma', 'mes', 'ce', 'cet', 'cette', 'pour', 'sur', 'dans', 'de', 'du', 'au',
  'demain', 'aujourd', 'hui', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche', 'prochain',
  'prochaine', 'soir', 'matin', 'semaine', 'evenement', 'événement', 'évènement', 'rappel', 'chose'
]);

/**
 * A usable record title has at least one real content word. Rejects what a parser may
 * leave behind from sentences like "Register my event for Friday" ("Friday", "on", "my event").
 */
export function isPlausibleTitle(title: string | undefined): title is string {
  if (!title) return false;
  const words = title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.some(word => word.length >= 2 && !NON_TITLE_WORDS.has(word) && !/^\d+$/.test(word));
}

function stripBoilerplate(text: string, patterns: RegExp[]): string {
  let out = text;
  for (const pattern of patterns) out = out.replace(pattern, ' ');
  return out.replace(/\s+/g, ' ').replace(/^[\s,.:;-]+|[\s,.:;?!-]+$/g, '').trim();
}

const TARGET_NOISE: RegExp[] = [
  /^(?:please|kindly|hey|xena|ok|okay|actually|can you|could you|would you|peux[- ]tu|pourrais[- ]tu|s'il te pla[iî]t)[\s,]+/gi,
  /\b(?:delete|remove|cancel|erase|clear|drop|forget|move|change|reschedule|postpone|push|shift|update|modify|edit|rename|supprime|annule|efface|enl[èe]ve|oublie|d[ée]place|d[ée]cale|reporte|change|modifie)\b/gi,
  /\b(?:my|the|a|an|this|that|mon|ma|mes|le|la|les|ce|cet|cette|un|une)\b/gi,
  /\b(?:reminders?|rappels?|events?|[ée]v[ée]nements?|alarms?|notes?|plans?|about|for|on|at|from|of|de|du|pour|sur|concernant)\b/gi,
  /\b(?:today|tomorrow|tonight|demain|aujourd'hui|ce soir|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|next|this|prochain|prochaine)\b/gi,
  /\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|h\d{0,2})?\b/gi,
  /\b(?:please|s'il te pla[iî]t|stp|svp|vault|volt|coffre|in|to|dans)\b/gi
];

function targetWords(text: string): string | undefined {
  const cleaned = stripBoilerplate(text, TARGET_NOISE);
  return cleaned.length >= 2 ? cleaned : undefined;
}

/** Splits "move my maths reminder to 7 PM" into the selector part and the new-value part. */
function splitUpdate(text: string): { selector: string; change: string } {
  const match = text.match(/^(.*?)\b(?:to|at|for|[àa]|au|pour)\s+(?=(?:\d|noon|midnight|midi|minuit|today|tomorrow|tonight|demain|next|this|on\s|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|january|february|march|april|may|june|july|august|september|october|november|december))(.*)$/i);
  if (match) return { selector: match[1], change: match[2] };
  return { selector: text, change: text };
}

export function planTasks(text: string, date: string): PlanTaskEntity[] {
  const tasks: PlanTaskEntity[] = [];
  try {
    for (const constraint of DailyScheduleEngine.parseTaskConstraints(text, date)) {
      if (!constraint.title || constraint.title.trim().length < 2) continue;
      // Statements about availability ("I am available between 8 and 6") are not tasks.
      if (/\b(?:available|availability|free between|disponible|libre entre)\b/i.test(constraint.title) ||
          /^(?:i am|i'm|i will be|i'll be|je suis|je serai)\b/i.test(constraint.title.trim())) continue;
      // The request itself ("can you help me organize tomorrow") is not one of the tasks.
      if (/^(?:can|could|would|will) you\b|^(?:please\s+)?help me\b|^(?:peux|pourrais)[- ]tu\b|^aide[- ]moi\b/i.test(constraint.title.trim()) ||
          /\b(?:organi[sz]e|planifie|organise|schedule everything|plan (?:my|the) (?:day|week))\b/i.test(constraint.title)) continue;
      if (!isPlausibleTitle(constraint.title)) continue;
      tasks.push({
        // "And finish my lab report" -> "Finish my lab report"
        title: constraint.title.trim().replace(/^(?:and|then|also|et|puis)\s+/i, '').replace(/^./, c => c.toUpperCase()),
        durationMinutes: constraint.hasExplicitDuration ? constraint.durationMinutes : undefined,
        fixedStartTime: constraint.hasExplicitStartTime && constraint.fixedStartTimeStr && isClockTime(constraint.fixedStartTimeStr)
          ? constraint.fixedStartTimeStr
          : undefined,
        priority: constraint.priority
      });
    }
  } catch { /* fall through to the simple splitter */ }
  if (tasks.length > 0) return tasks;

  // Simple fallback: "<activity> for <duration>" fragments.
  for (const fragment of text.split(/,|;|\band\b|\bet\b|\.\s/i)) {
    const duration = extractDurationFromText(fragment);
    if (!duration) continue;
    const title = stripBoilerplate(fragment, [
      /\b(?:i|we)\s+(?:need|have|want|must|should)\s+to\b/gi,
      /\bfor\s+[\w.]+\s*(?:hours?|hrs?|minutes?|mins?)\b/gi,
      /\bpendant\s+[\w.]+\s*(?:heures?|minutes?)\b/gi
    ]);
    if (title.length >= 2) tasks.push({ title, durationMinutes: (duration as any).minutes ?? (duration as any).durationMinutes });
  }
  return tasks;
}

export function availability(text: string): Pick<IntentEntities, 'availableFrom' | 'availableUntil'> {
  const match = text.match(/\b(?:available|free|disponible|libre)\b[^.]*?\b(?:between|from|entre|de)\s+(.+?)\s+(?:and|to|until|till|et|[àa]|jusqu'[àa])\s+([^.,;]+)/i)
    || text.match(/\bbetween\s+(.+?)\s+and\s+([^.,;]+)/i)
    || text.match(/\bentre\s+(.+?)\s+et\s+([^.,;]+)/i);
  if (!match) return {};
  const from = extractTimeFromText(match[1]);
  const until = extractTimeFromText(match[2]);
  return {
    availableFrom: from && isClockTime(from) ? from : undefined,
    availableUntil: until && isClockTime(until) ? until : undefined
  };
}

// --------------------------------------------------------------------------------------
// Fallback classifier
// --------------------------------------------------------------------------------------

const P = {
  vaultRetrieve: /\b(?:what did i (?:ask|tell|want) you to (?:remember|keep|save|store|note)|what (?:do|did) you (?:remember|have saved|keep)|what(?:'s| is| do i have) in my vault|show (?:me )?my vault|open my vault|what have i (?:saved|stored)|what did i (?:save|store)|do you remember (?:what|where|when|who|my|the|that)|remind me what i (?:told|asked) you|check my vault|search my vault|qu'est[- ]ce que je t'ai (?:demand[ée] de (?:retenir|garder|noter)|dit de retenir)|qu'y a[- ]t[- ]il dans mon (?:coffre|vault)|montre[- ]moi mon (?:coffre|vault)|tu te souviens (?:de|que|où|quand))/i,
  // A Vault COMMAND: an imperative addressed to Xena, or an explicit "…in my vault".
  // "I need to remember that…" is a statement about the student, not a command (see vaultMention).
  vaultSave: /(?:^\s*(?:vault|vaults|volt|volts|valts|coffre)\b(?!\s+(?:is|are|was|has|does|can|est)\b)|^\s*(?:(?:hey|ok|okay|so|xena|please|kindly|bonjour|salut)[\s,]+)*(?:(?:can|could|would|will) you (?:please )?|(?:peux|pourrais)[- ]tu )?(?:remember (?:that|this)|retiens (?:que|ceci|cela|ça)|souviens[- ]toi (?:que|de)|m[ée]morise)\b|\b(?:save|store|keep|put|note|add|record)\b[^.?!]*\b(?:in|to|into)\s+(?:my\s+|the\s+)?vault\b|\b(?:garde|enregistre|note|mets)\b[^.?!]*\bdans\s+(?:mon|le)\s+(?:coffre|vault)\b)/i,
  vaultMention: /\b(?:i|we)\s+(?:really\s+|just\s+|also\s+|absolutely\s+)?(?:need|have|ought|want|must|should|got|'ve got)(?:\s+to)?\s+(?:try\s+to\s+)?(?:remember|not forget|keep in mind)\s+that\s+(.{6,})$|\b(?:il faut que je|je dois|je ne dois pas)\s+(?:me souvenir|me rappeler|oublier)\s+que\s+(.{6,})$/i,
  vaultDelete: /\b(?:delete|remove|erase|forget|clear|supprime|efface|oublie|enl[èe]ve)\b[^.?!]*\b(?:vault|note|memory|what i (?:told|asked) you|coffre|m[ée]moire)\b/i,
  vaultUpdate: /\b(?:update|change|correct|edit|modify|modifie|corrige|mets [àa] jour)\b[^.?!]*\b(?:vault|note|coffre)\b/i,

  reminderList: /\b(?:what|which|show|list|see|view|display|tell me|do i have|have i got|any|quels?|quelles?|montre|affiche|liste|ai[- ]je)\b[^.?!]*\b(?:reminders?|rappels?)\b/i,
  reminderDelete: /\b(?:delete|remove|cancel|erase|clear|drop|supprime|annule|efface|enl[èe]ve)\b[^.?!]*\b(?:reminders?|rappels?|alarms?)\b/i,
  reminderUpdate: /\b(?:move|change|reschedule|postpone|push|shift|update|modify|edit|rename|d[ée]place|d[ée]cale|reporte|modifie)\b[^.?!]*\b(?:reminders?|rappels?|alarms?)\b/i,
  reminderCreate: /\b(?:remind me|set (?:up )?(?:a|an|another) (?:reminder|alarm)|create (?:a|an|another|me a) reminder|add (?:a|an|another) reminder|make (?:a|an|another) reminder|schedule (?:a|an|another) reminder|don'?t let me forget|rappelle[- ]moi|fais[- ]moi penser|pr[ée]viens[- ]moi|(?:cr[ée]e|ajoute|mets|programme)[- ]?(?:moi\s+)?un rappel)\b|^\s*(?:new\s+|a\s+|nouveau\s+|un\s+)?(?:reminder|rappel)\s*[:\-–]/i,

  eventList: /\b(?:what|which|show|list|see|view|display|tell me|do i have|have i got|any|quels?|quelles?|montre|affiche|liste|ai[- ]je)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?|on my calendar|calendrier)\b/i,
  eventDelete: /\b(?:delete|remove|cancel|erase|drop|supprime|annule|efface|enl[èe]ve)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?)\b/i,
  eventUpdate: /\b(?:move|change|reschedule|postpone|push|shift|update|modify|edit|rename|d[ée]place|d[ée]cale|reporte|modifie)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?)\b/i,
  eventCreate: /(?:\b(?:register|add|create|save|schedule|put|note|record|log|enregistre|ajoute|cr[ée]e|inscris|note)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?|to my calendar|in my calendar|[àa] mon (?:calendrier|agenda))\b|^\s*(?:please\s+)?(?:register|enregistre|inscris)\b|^\s*(?:new\s+|an?\s+|nouvel\s+|un\s+)?(?:event|[ée]v[ée]nement)\s*[:\-–])/i,

  planRetrieve: /\b(?:what(?:'s| is)|show|see|view|display|open|tell me|montre|affiche|quel est)\b[^.?!]*\b(?:my|mon|ma)\s+(?:plan|schedule|planning|programme|emploi du temps)\b/i,
  planUpdate: /\b(?:move|change|update|adjust|modify|swap|remove|add|shift|d[ée]place|modifie|ajoute|enl[èe]ve|change)\b[^.?!]*\b(?:(?:my|the|mon|le)\s+(?:plan|schedule|planning|programme)|(?:in|to|from|dans|[àa]|de) (?:my|the|mon|le) (?:plan|schedule|planning))\b/i,
  planGenerate: /(?:\b(?:organi[sz]e|plan|schedule|arrange|structure|planifie|organise)\b[^.?!]*\b(?:my|ma|mon|mes)\s+(?:day|week|morning|afternoon|evening|night|schedule|time|tasks?|work|revision|study|journ[ée]e|semaine|matin[ée]e|apr[èe]s[- ]midi|soir[ée]e|temps|t[âa]ches?|r[ée]visions?)\b|\b(?:organi[sz]e|plan|planifie|organise)\s+(?:for\s+)?(?:tomorrow|today|tonight|the day|the week|this week|next week|demain|aujourd'hui|la journ[ée]e|la semaine)\b|\b(?:make|create|generate|build|give me|draw up|prepare|fais|cr[ée]e|g[ée]n[èe]re|pr[ée]pare)\b[^.?!]*\b(?:plan|schedule|timetable|planning|programme|emploi du temps)\b|\b(?:organi[sz]e|plan|organise|planifie)\s+(?:it|this|that|these|them|all (?:of )?(?:this|that)|ça|cela|tout ça)\b)/i,

  studyQuery: /\b(?:weak(?:est)? (?:subjects?|courses?)|strong(?:est)? subjects?|which subjects?|my subjects|my courses|confidence levels?|study progress|academic progress|how am i doing|my exams?|when (?:is|are) my exams?|exam dates?|days? (?:left|until)[^.?!]*exam|what should i (?:study|revise|focus on)|study tracking|mati[èe]res? faibles?|mes mati[èe]res|mes examens|quand (?:est|sont) mes? examens?|que dois[- ]je r[ée]viser)\b/i,

  correction: /^\s*(?:actually|no[, ]|wait|sorry|oops|correction|en fait|finalement|non[, ]|pardon|attends)\b|\b(?:make (?:that|it)|change (?:that|it) to|move (?:that|it) to|instead|rather|plut[oô]t|[àa] la place)\b/i,

  eventMention: /\b(?:i|we)\s+(?:have|got|am attending|will attend|am going to|have got)\b[^.?!]*\b(?:an? |my |the )?(?:event|meeting|conference|workshop|seminar|ceremony|party|wedding|concert|appointment|interview|gala)\b|\bj'ai\b[^.?!]*\b(?:un |une |mon |ma )?(?:[ée]v[ée]nement|r[ée]union|conf[ée]rence|c[ée]r[ée]monie|f[êe]te|mariage|rendez[- ]vous|entretien)\b/i,

  capabilityQuestion: /^(?:can|could|do|does|are|is|will|would)\s+(?:you|xena)\b[^.!]*\?\s*$|^(?:peux|pourrais|sais)[- ]tu\b[^.!]*\?\s*$/i
};

function base(intent: IntentName, explicit: boolean, entities: IntentEntities, language: string, confidence: number, reason: string): IntentResult {
  return {
    intent,
    confidence,
    explicitActionRequested: explicit,
    requiresClarification: false,
    continuesPending: false,
    language,
    complexity: 'simple',
    entities,
    additionalActions: [],
    reasoningSummary: reason,
    source: 'heuristic'
  };
}

/** Entities for a message that answers a pending clarification question. */
export function extractContinuationEntities(text: string, missing: string[], now: ZonedNow): IntentEntities {
  // A bare number answers "what time?": "7" means "at 7".
  const bareHour = missing.includes('time') && /^\s*\d{1,2}(?::\d{2})?\s*[.!]?\s*$/.test(text);
  const entities: IntentEntities = { ...dateEntity(text, now), ...timeEntity(bareHour ? `at ${text.trim().replace(/[.!]$/, '')}` : text) };
  if (bareHour) return entities;
  const offsets = extractNotificationOffsets(text);
  if (offsets.length) entities.notificationOffsetsMinutes = offsets;
  if (missing.includes('title') || missing.includes('content')) {
    const candidate = stripBoilerplate(text, [
      // Longest phrasings first so "it's called X" is not left as "called X".
      /^(?:(?:it|that|this)(?:'?s| is) (?:called|named|titled)|(?:its|the) name is|the (?:event|reminder|title) is(?: called)?|(?:[çc]a|il|elle) s'appelle|(?:c'est|ce sera) (?:appel[ée]|nomm[ée])|called|named|titled|it'?s|it is|that'?s|that is|its|c'est|nomm[ée]|appel[ée])\s+/i,
      /\b(?:please|s'il te pla[iî]t|stp|svp)\b/gi
    ]);
    const looksLikeOnlyWhen = (entities.date || entities.time) && candidate.split(/\s+/).length <= 3 &&
      (extractExplicitDateFromText(candidate, now.wallClock).isExplicit || Boolean(extractTimeFromText(candidate)));
    if (candidate.length >= 2 && !looksLikeOnlyWhen) {
      if (missing.includes('title')) entities.title = candidate;
      if (missing.includes('content')) entities.content = candidate;
    }
  }
  return entities;
}

export function heuristicClassify(text: string, state: ConversationState, now: ZonedNow): IntentResult {
  // Spoken clock times are rewritten to digits, and a correction made within the utterance
  // ("tomorrow… actually no, Friday") is resolved, once, for every parser used below.
  const trimmed = resolveSelfCorrection(spokenTimeToDigits(text.trim()))
    // "around 10 in the morning" is a time; "about 3 hours" is not.
    .replace(/\b(?:around|about|approximately|roughly|vers|environ)\s+(?=\d{1,2}(?::\d{2}|h\d{0,2}\b|\s*(?:am|pm|a\.m|p\.m|in the (?:morning|afternoon|evening)|at night|o'clock|du (?:matin|soir))))/gi, 'at ');
  const language = detectLanguage(trimmed);
  const isQuestion = /\?\s*$/.test(trimmed) || /^(?:what|when|where|who|why|how|which|is|are|do|does|did|can|could|should|would|will|qu'|quoi|quand|où|qui|pourquoi|comment|quel|quelle|est[- ]ce)\b/i.test(trimmed);
  // "Can you create reminders?" asks what Xena is able to do. "Can you remind me…?" and
  // "Can you set a reminder for 5 PM?" are polite requests: they name the student or a time.
  const isCapabilityQuestion = P.capabilityQuestion.test(trimmed)
    && !/\b(?:me|my|mine|us|our|moi|mon|ma|mes|nous)\b/i.test(trimmed)
    && !extractExplicitDateFromText(trimmed, now.wallClock).isExplicit
    && !extractTimeFromText(trimmed);

  // --- Vault ------------------------------------------------------------------------
  if (P.vaultRetrieve.test(trimmed)) {
    const about = trimmed.match(/\b(?:about|regarding|concerning|on|for|sur|concernant|[àa] propos de)\s+(.+?)[?.!]*$/i);
    return base('vault_retrieve', true, { query: about ? about[1].trim() : undefined }, language, 0.9, 'Explicit request to recall saved information.');
  }
  if (P.vaultDelete.test(trimmed)) {
    return base('vault_delete', true, { targetTitle: targetWords(trimmed), query: targetWords(trimmed) }, language, 0.85, 'Explicit request to delete a Vault note.');
  }
  if (P.vaultUpdate.test(trimmed)) {
    return base('vault_update', true, { targetTitle: targetWords(splitUpdate(trimmed).selector) }, language, 0.75, 'Explicit request to change a Vault note.');
  }
  if (P.vaultSave.test(trimmed) && !isQuestion) {
    const vaultMarker = trimmed
      .replace(/^(?:please\s+)?(?:remember|save|store|keep|put|note|add|record)\s+(?:this|that|it)?\s*(?:in|to|into)\s+(?:my\s+|the\s+)?vault\s*[:,\-]?\s*/i, '')
      .replace(/\s*(?:in|to|into)\s+(?:my\s+|the\s+)?vault\s*[.!]?$/i, '')
      .replace(/^(?:retiens|souviens[- ]toi)\s+(?:que|de)\s+/i, '')
      .replace(/\s*dans\s+(?:mon|le)\s+(?:coffre|vault)\s*[.!]?$/i, '');
    const extracted = extractVaultContent(vaultMarker);
    const content = extracted.content && !/^(?:this|that|it|ceci|cela|ça)$/i.test(extracted.content.trim()) ? extracted.content.trim() : undefined;
    return base('vault_save', true, { content }, language, 0.9, 'Explicit request to keep information in the Vault.');
  }

  // --- Read-only lookups --------------------------------------------------------------
  if (P.reminderList.test(trimmed) && isQuestion || /^(?:show|list|view|display|montre|affiche|liste)\b[^.?!]*\b(?:reminders?|rappels?)\b/i.test(trimmed)) {
    return base('list_reminders', true, { ...dateEntity(trimmed, now) }, language, 0.85, 'Request to see existing reminders.');
  }
  if (P.eventList.test(trimmed) && isQuestion || /^(?:show|list|view|display|montre|affiche|liste)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?)\b/i.test(trimmed)) {
    return base('list_events', true, { ...dateEntity(trimmed, now) }, language, 0.85, 'Request to see existing events.');
  }
  if (P.studyQuery.test(trimmed)) {
    return base('study_tracking_query', true, { query: trimmed }, language, 0.8, 'Question about recorded study data.');
  }

  // --- Reminders ----------------------------------------------------------------------
  if (P.reminderDelete.test(trimmed)) {
    const when = dateEntity(trimmed, now);
    return base('delete_reminder', true, { targetTitle: targetWords(trimmed), targetDate: when.date, targetReference: targetWords(trimmed) ? 'named' : undefined }, language, 0.88, 'Explicit request to delete a reminder.');
  }
  if (P.reminderUpdate.test(trimmed)) {
    const { selector, change } = splitUpdate(trimmed);
    const selectorDate = selector !== change ? dateEntity(selector, now).date : undefined;
    const title = targetWords(selector);
    return base('update_reminder', true, {
      ...dateEntity(change, now), ...timeEntity(change),
      targetTitle: title, targetDate: selectorDate, targetReference: title ? 'named' : undefined
    }, language, 0.85, 'Explicit request to change a reminder.');
  }
  if (P.reminderCreate.test(trimmed) && !isCapabilityQuestion) {
    const params = extractReminderParams({}, trimmed, now.wallClock);
    const entities: IntentEntities = { title: params.title?.trim() || undefined };
    if (params.isDateExplicit && params.date) entities.date = params.date;
    if (params.isTimeExplicit && isClockTime(params.time)) entities.time = params.time.slice(0, 5);
    else if (params.time && params.time.startsWith('AMBIGUOUS:')) {
      const hour = Number.parseInt(params.time.split(':')[1], 10);
      if (Number.isFinite(hour)) entities.ambiguousHour = hour;
    }
    if (!entities.time) {
      const dayPart = detectDayPart(trimmed);
      if (dayPart) entities.dayPart = dayPart;
    }
    if (params.repeat && params.repeat !== 'none') entities.repeat = params.repeat;
    if (params.priority && params.priority !== 'medium') entities.priority = params.priority;
    const offsets = extractNotificationOffsets(trimmed);
    if (offsets.length) entities.notificationOffsetsMinutes = offsets;
    return base('create_reminder', true, entities, language, 0.92, 'Explicit reminder command.');
  }

  // --- Events -------------------------------------------------------------------------
  if (P.eventDelete.test(trimmed)) {
    const when = dateEntity(trimmed, now);
    return base('delete_event', true, { targetTitle: targetWords(trimmed), targetDate: when.date, targetReference: targetWords(trimmed) ? 'named' : undefined }, language, 0.88, 'Explicit request to delete an event.');
  }
  if (P.eventUpdate.test(trimmed)) {
    const { selector, change } = splitUpdate(trimmed);
    const title = targetWords(selector);
    return base('update_event', true, {
      ...dateEntity(change, now), ...timeEntity(change),
      targetTitle: title, targetReference: title ? 'named' : undefined
    }, language, 0.85, 'Explicit request to change an event.');
  }
  if (P.eventCreate.test(trimmed) && !isQuestion) {
    const params = extractEventParams(trimmed, undefined, now.wallClock);
    const entities: IntentEntities = {};
    if (params.isTitleValid && isPlausibleTitle(params.title)) entities.title = params.title.trim();
    if (params.isDateExplicit && params.date && params.date !== 'Not specified') entities.date = params.date;
    if (params.isTimeExplicit && isClockTime(params.time)) entities.time = params.time.slice(0, 5);
    if (params.isLocationExplicit && params.location && params.location !== 'Not specified') entities.location = params.location;
    const offsets = extractNotificationOffsets(trimmed);
    if (offsets.length) entities.notificationOffsetsMinutes = offsets;
    return base('create_event', true, entities, language, 0.9, 'Explicit event registration command.');
  }

  // --- Planning -----------------------------------------------------------------------
  // "Why did you suggest that schedule?" explains the existing plan; it never builds a new one.
  if (/\b(?:why|explain|how come|pourquoi|explique)\b[^.!]*\b(?:plan|schedule|planning|programme|order|that way|comme [çc]a)\b/i.test(trimmed) && (state.last_kind === 'plan' || /\b(?:plan|schedule|planning|programme)\b/i.test(trimmed))) {
    return base('retrieve_plan', true, { ...dateEntity(trimmed, now), query: 'explain' }, language, 0.8, 'Asks for the reasoning behind the existing plan.');
  }
  // A relative edit to the plan just discussed: "make the second activity shorter…".
  if (state.last_kind === 'plan' &&
      /\b(?:activity|activities|task|block|session|one|activit[ée]s?|t[âa]che|bloc)\b/i.test(trimmed) &&
      /\b(?:shorter|longer|more time|less time|extend|shorten|reduce|swap|plus court|plus long|plus de temps|moins de temps)\b/i.test(trimmed)) {
    return base('update_plan', true, { query: trimmed }, language, 0.8, 'Relative edit to the plan just discussed.');
  }
  if (P.planRetrieve.test(trimmed) && !P.planGenerate.test(trimmed)) {
    return base('retrieve_plan', true, { ...dateEntity(trimmed, now) }, language, 0.8, 'Request to see a saved plan.');
  }
  if (P.planUpdate.test(trimmed) && !/\b(?:make|create|generate|build|fais|cr[ée]e|g[ée]n[èe]re)\b/i.test(trimmed)) {
    return base('update_plan', true, { ...dateEntity(trimmed, now), query: trimmed }, language, 0.7, 'Request to change a saved plan.');
  }
  if (P.planGenerate.test(trimmed) && !isCapabilityQuestion) {
    const when = dateEntity(trimmed, now);
    const date = when.date || now.date;
    const tasks = planTasks(trimmed, date);
    const result = base('generate_plan', true, { ...when, tasks: tasks.length ? tasks : undefined, ...availability(trimmed) }, language, 0.88, 'Explicit request to organise a schedule.');
    result.complexity = tasks.length >= 5 ? 'complex' : tasks.length >= 2 ? 'moderate' : 'simple';
    return result;
  }

  // --- Correction of the record just handled -------------------------------------------
  if (P.correction.test(trimmed) && state.last_kind && (state.last_kind === 'reminder' || state.last_kind === 'event')) {
    const entities: IntentEntities = { ...dateEntity(trimmed, now), ...timeEntity(trimmed), targetReference: 'last' };
    if (entities.date || entities.time || entities.ambiguousHour !== undefined) {
      return base(state.last_kind === 'reminder' ? 'update_reminder' : 'update_event', true, entities, language, 0.8, 'Correction of the item just handled.');
    }
  }

  // --- Mention without a request: a candidate Xena may OFFER, never execute --------------
  const vaultMention = trimmed.match(P.vaultMention);
  if (vaultMention && !isQuestion) {
    const content = (vaultMention[1] || vaultMention[2] || '').replace(/[.!\s]+$/, '').trim();
    if (content.length >= 6) {
      return base('vault_save', false, { content }, language, 0.6, 'The student said they need to remember something but did not ask Xena to save it.');
    }
  }
  if (P.eventMention.test(trimmed) && !isQuestion) {
    const params = extractEventParams(trimmed, undefined, now.wallClock);
    const entities: IntentEntities = {};
    if (params.isTitleValid && isPlausibleTitle(params.title)) entities.title = params.title.trim();
    if (params.isDateExplicit && params.date && params.date !== 'Not specified') entities.date = params.date;
    if (params.isTimeExplicit && isClockTime(params.time)) entities.time = params.time.slice(0, 5);
    if (entities.date) {
      return base('create_event', false, entities, language, 0.6, 'The student mentioned an event but did not ask to register it.');
    }
  }

  return base(isQuestion ? 'general_question' : 'conversation', false, {}, language, 0.7, 'No explicit application command.');
}
