import type { ConversationState, IntentEntities, IntentName, IntentResult, PlanTaskEntity } from '../orchestration/types.js';
import { MUTATING_INTENTS } from '../orchestration/types.js';
import { extractEventParams, extractExplicitDateFromText, extractReminderParams } from '../utils/reminderParser.js';
import { extractDurationFromText, extractTimeFromText } from '../utils/timeUtils.js';
import { extractVaultContent } from '../server/contextualNormalizer.js';
import { DailyScheduleEngine } from '../services/DailyScheduleEngine.js';
import { isClockTime, ZonedNow } from '../utils/timezone.js';
import { foldAccents, matchFolded, nfc, replaceFolded } from '../utils/textFold.js';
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

// Every pattern in this file is tested against accent-folded text (see utils/textFold.ts):
// `\b` does not see a word boundary next to "é" or "à", so French would silently not match.

export function isAffirmation(text: string): boolean {
  return AFFIRMATION.test(foldAccents(text.trim()));
}

export function isNegation(text: string): boolean {
  return NEGATION.test(foldAccents(text.trim()));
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
  'organi[sz]', 'plan', 'arrang', 'save', 'store', 'remember', 'retien', 'reten', 'souvien', 'm[ée]moris',
  'forget', 'oubli', 'instead', 'actually', 'plut[oô]t',
  // domain nouns
  'event', '[ée]v[ée]nement', 'meeting', 'r[ée]union', 'appointment', 'rendez', 'conference', 'vault', 'volt', 'coffre',
  'timetable', 'emploi du temps', 'exam', 'subject', 'mati[èe]re', 'course', 'cours', 'assessment', 'deadline',
  'calendar', 'calendrier', 'agenda', 'alarm', 'notif',
  // questions about recorded study data ("what should I study first?", "how am I doing?")
  'what should i', 'how am i doing', 'weak', 'confidence', 'progress', 'que dois', 'faibles?'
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
  if (ACTION_SIGNAL.test(foldAccents(text))) return true;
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

const ACTION_VERBS_EN = 'remind|set|create|add|make|schedule|register|save|store|keep|remember|note|record|put|book|log|delete|remove|cancel|erase|clear|drop|forget|move|change|reschedule|postpone|push|shift|update|modify|edit|rename|organi[sz]e|plan|arrange|generate|build|prepare|draw up|notify|alert|wake|shorten|extend|lengthen|reduce|swap';
const ACTION_VERBS_FR = 'rappelle|rappelez|cr[ée]e|cr[ée]ez|cr[ée]er|ajoute|ajoutez|ajouter|enregistre|enregistrez|enregistrer|inscris|note|notez|noter|sauvegarde|garde|gardez|retiens|retenez|m[ée]morise|mets|mettez|supprime|supprimez|supprimer|annule|annulez|annuler|efface|effacez|enl[èe]ve|oublie|d[ée]place|d[ée]cale|reporte|change|changez|changer|modifie|modifiez|modifier|renomme|organise|organisez|organiser|planifie|planifiez|planifier|g[ée]n[èe]re|pr[ée]pare|pr[ée]viens|programme|raccourcis|allonge|rallonge|r[ée]duis|augmente|prolonge|[ée]change|corrige|souviens[- ]toi';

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
  // An utterance addressed to the Vault ("Vault: …", spoken "volt remember that…").
  /^\s*(?:vault|vaults|volt|volts|valts|coffre)\b(?!\s+(?:is|are|was|has|does|can|est)\b)/i,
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
  const trimmed = foldAccents(text.trim());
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
export function detectDayPart(rawText: string): IntentEntities['dayPart'] | undefined {
  const text = foldAccents(rawText);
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
const TIME_WORDS = /(?:\b(?:at|around|about|vers)|(?<![A-Za-zÀ-ÿ])à)\s+\d{1,2}(?::\d{2}|h\d{0,2})?\s*(?:am|pm|a\.m\.|p\.m\.)?(?:\s+(?:in the|this|at)\s+(?:morning|afternoon|evening|night))?/gi;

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

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)';
const DATE_LIKE = new RegExp(
  `\\b${MONTH}\\.?\\s+(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th)?\\b|\\b\\d{1,2}(?:st|nd|rd|th|er)?\\s+(?:of\\s+)?${MONTH}\\b|\\b\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b`, 'i');

/**
 * A date the student wrote that does not exist ("February 30th", "31/04"): returns it as
 * written, or undefined when the text holds no such expression. Xena then asks which day is
 * meant — it must never quietly fall back to today.
 */
export function unresolvedDateExpression(text: string, wallClock: Date): string | undefined {
  const source = nfc(text || '');
  const match = DATE_LIKE.exec(foldAccents(source));
  if (!match) return undefined;
  const written = source.slice(match.index, match.index + match[0].length);
  return extractExplicitDateFromText(written, wallClock).isExplicit ? undefined : written;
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

const NON_ANSWER = /^(?:h+m+|u+m+|u+h+|er+m*|well|wait|hold on|one (?:sec|second|moment|minute)|just a (?:sec|second|moment|minute)|give me a (?:sec|second|moment|minute)|let me (?:think|see|check)|i(?:'m| am) not sure|not sure|i don'?t know|i do not know|no idea|dunno|good question|e+u+h+|attends|une (?:seconde|minute)|un instant|je ne sais pas|je sais pas|j'en sais rien|aucune idee|laisse[- ]moi (?:reflechir|voir|verifier)|je reflechis|bonne question)\b/i;

/**
 * True when a message is a hesitation rather than an answer: "Hmm, let me think.",
 * "I'm not sure yet", "Je ne sais pas". Asked "What should I remind you about?", such a
 * reply must leave the question open — it is not the name of the reminder.
 */
export function isNonAnswer(text: string): boolean {
  const folded = foldAccents(text.trim());
  if (!NON_ANSWER.test(folded) || folded.split(/\s+/).length > 9) return false;
  return !extractTimeFromText(spokenTimeToDigits(folded)) && !extractExplicitDateFromText(folded).isExplicit;
}

/** True when Xena created or changed a reminder or event in the turn just before this one. */
export function handledInPreviousTurn(state: ConversationState): boolean {
  const kind = state.last_kind;
  if (kind !== 'reminder' && kind !== 'event') return false;
  const turn = state.last_refs[kind]?.turn;
  return turn !== undefined && turn === (state.turn_count || 0);
}

const WHEN_TOKENS = /\b(?:today|tomorrow|tonight|noon|midnight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|next|this|week|month|o'clock|am|pm|a\.m|p\.m|morning|afternoon|evening|night|demain|aujourd'hui|apres[- ]demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre|prochaine?|semaine|mois|midi|minuit|heures?|h|matin|soir|apres[- ]midi|nuit)\b/g;
const WHEN_FILLERS = /\b(?:and|oh|ok|okay|so|at|on|for|around|about|in|the|of|by|et|a|au|le|la|ce|cette|pour|vers|de|du|please|s'il te plait|stp|svp|merci|thanks)\b/g;

/**
 * True when the message is nothing but a time and/or a date: "At 8 PM", "On Friday",
 * "Demain à 18h". Said right after Xena handled a reminder or event, it adjusts that record.
 */
export function isBareWhenExpression(text: string): boolean {
  const folded = foldAccents(spokenTimeToDigits(text.trim())).toLowerCase();
  if (!folded || folded.split(/\s+/).length > 7) return false;
  const hasWhen = Boolean(extractTimeFromText(folded)) || extractExplicitDateFromText(folded).isExplicit
    || /\b(?:noon|midnight|midi|minuit)\b/.test(folded);
  if (!hasWhen) return false;
  const rest = folded
    .replace(/\d+(?:st|nd|rd|th|er)?/g, ' ')
    .replace(WHEN_TOKENS, ' ')
    .replace(WHEN_FILLERS, ' ')
    .replace(/[\s:.,;!?'’-]+/g, '');
  return rest.length === 0;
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
  // Clock times only. A bare number is part of the name ("my chapter 3 reminder").
  /\b(?:at|around|by|vers)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|h\d{0,2})?(?![A-Za-z0-9])/gi,
  /\b\d{1,2}(?::\d{2}\s*(?:am|pm|a\.m\.|p\.m\.)?|\s*(?:am|pm|a\.m\.|p\.m\.|h\d{0,2}))(?![A-Za-z0-9])/gi,
  /\b(?:reminders?|rappels?|events?|[ée]v[ée]nements?|alarms?|notes?|plans?|about|for|on|at|from|of|de|du|pour|sur|concernant)\b/gi,
  /\b(?:today|tomorrow|tonight|demain|aujourd'hui|ce soir|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|next|this|prochain|prochaine)\b/gi,
  /\b(?:please|s'il te pla[iî]t|stp|svp|vault|volt|coffre|in|to|dans|du|des)\b/gi,
  // Words `\b` cannot delimit because they start or end with an accented letter.
  /(?<![A-Za-zÀ-ÿ])(?:[ée]v[ée]nements?|[àa] propos|au sujet)(?![A-Za-zÀ-ÿ])/gi,
  /(?<![A-Za-zÀ-ÿ])à(?![A-Za-zÀ-ÿ])/gi
];

function targetWords(text: string): string | undefined {
  const cleaned = stripBoilerplate(text, TARGET_NOISE);
  return cleaned.length >= 2 ? cleaned : undefined;
}

/** Splits "move my maths reminder to 7 PM" into the selector part and the new-value part. */
function splitUpdate(text: string): { selector: string; change: string } {
  const match = text.match(/^(.*?)(?<![A-Za-zÀ-ÿ])(?:to|at|for|[àa]|au|pour)\s+(?=(?:\d|noon|midnight|midi|minuit|today|tomorrow|tonight|demain|next|this|on\s|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|january|february|march|april|may|june|july|august|september|october|november|december))(.*)$/i);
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

/** Words that stand in for content the student has not given yet ("save something in my vault"). */
const PLACEHOLDER_CONTENT = /^(?:this|that|it|ceci|cela|ca|something|some thing|anything|a note|a thing|stuff|things|quelque chose|un truc|une note|une chose|des choses)$/i;

export function isPlaceholderContent(text: string): boolean {
  return PLACEHOLDER_CONTENT.test(foldAccents((text || '').trim().replace(/[\s.!?]+$/, '')));
}

// Where a title stops and the date, time or place begins (tested on folded text).
const TITLE_END = /\s+(?:(?:on|at|this|next|tomorrow|today|tonight|from|le|ce|cette|demain|aujourd'hui|apres[- ]demain|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|monday|tuesday|wednesday|thursday|friday|saturday|sunday|au|chez|dans)(?=\s|$)|a\s+(?:\d|la\s|l')|vers\s+\d)/i;

/** "Gala vendredi à 19h" -> "Gala". */
function cutTitle(tail: string): string | undefined {
  const source = nfc(tail);
  const end = foldAccents(source).search(TITLE_END);
  const title = (end >= 0 ? source.slice(0, end) : source)
    .replace(/["«»]+/g, ' ').replace(/\s+/g, ' ').replace(/^[\s,.:;'-]+|[\s,.:;?!'-]+$/g, '').trim();
  return isPlausibleTitle(title) ? title : undefined;
}

/** An event the student names: "an event called X …", "un événement appelé X …", "Événement : X …". */
function namedEventTitle(text: string): string | undefined {
  const named = matchFolded(/\b(?:called|named|titled|entitled|appele+|nomme+|intitule+|baptise+)\s+(.+)$/i, text)
    || matchFolded(/\b(?:events?|evenements?)\s*[:–-]\s*(.+)$/i, text);
  return named ? cutTitle(named[1]) : undefined;
}

/** "… au Palais des Congrès", "… à la Bibliothèque centrale", "… chez Marie". */
function frenchLocation(text: string): string | undefined {
  const place = matchFolded(/\s(?:au|a la|a l'|chez)\s*([A-Z][^.,;!?]{1,40}?)(?=\s+(?:le|ce|cette|demain|a\s+\d|vers\s+\d|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b|[.,;!?]|$)/, text);
  return place ? place[1].trim() : undefined;
}

const EN_WHEN = /\b(?:at|from|by)\s+\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)?|\b(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b\d{4}-\d{2}-\d{2}\b/gi;

/**
 * "… on Friday at 3 PM at the Main Hall": a place named AFTER the date and time. Looking
 * only there keeps a title such as "Night at the Museum" from being read as a location.
 */
function englishLocation(text: string): string | undefined {
  let end = -1;
  for (const match of text.matchAll(EN_WHEN)) end = (match.index ?? 0) + match[0].length;
  if (end < 0) return undefined;
  const place = text.slice(end).match(/^\s*,?\s*(?:at|in)\s+(?:the\s+)?([A-Z][\w' -]{1,40}?)\s*[.,;!?]*$/);
  return place ? place[1].trim() : undefined;
}

/**
 * Entities of an event sentence. The legacy extractor reads English only and returns a
 * sentence it could not parse whole as the "title"; this adds what French needs and never
 * lets a command sentence become the name of an event.
 */
function eventEntities(text: string, now: ZonedNow): IntentEntities {
  const params = extractEventParams(text, undefined, now.wallClock);
  const entities: IntentEntities = {};
  if (params.isTitleValid && isPlausibleTitle(params.title)) entities.title = params.title.trim();
  const named = namedEventTitle(text);
  if (named && (!entities.title || entities.title.length > named.length + 8)) entities.title = named;
  if (entities.title && entities.title !== named &&
      /^(?:enregistre[rz]?|ajoute[rz]?|cree[rz]?|inscris|note[rz]?|mets|j'ai|je|nous|on a)\b/i.test(foldAccents(entities.title))) {
    delete entities.title;
  }
  if (params.isDateExplicit && params.date && params.date !== 'Not specified') entities.date = params.date;
  else {
    const impossible = unresolvedDateExpression(text, now.wallClock);
    if (impossible) entities.unresolvedDate = impossible;
  }
  if (params.isTimeExplicit && isClockTime(params.time)) entities.time = params.time.slice(0, 5);
  if (params.isLocationExplicit && params.location && params.location !== 'Not specified') entities.location = params.location;
  else {
    const place = frenchLocation(text) || englishLocation(text);
    if (place) entities.location = place;
  }
  return entities;
}

// ---- French reminders -------------------------------------------------------------------
// The legacy reminder parser reads English: given "Rappelle-moi de réviser la chimie
// vendredi à 18h" it returns the whole sentence as the title and no date.

const FR_REMINDER_COMMAND = /\b(?:rappelle[- ]moi|fais[- ]moi penser|previens[- ]moi|(?:cree|ajoute|mets|programme)[- ]?(?:moi\s+)?un rappel)\b|^\s*(?:nouveau\s+|un\s+)?rappel\s*[:–-]/i;
const FR_REMINDER_REST = /^.*?(?:rappelle[- ]moi|fais[- ]moi penser|previens[- ]moi|(?:cree|ajoute|mets|programme)[- ]?(?:moi\s+)?un rappel|rappel\s*[:–-])\s*[:,]?\s*(.*)$/i;
const FR_JOUR = '(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)';
const FR_MOIS = '(?:janvier|fevrier|mars|avril|mai|juin|juillet|aout|septembre|octobre|novembre|decembre)';
// Every way a French sentence says WHEN (removed from the title; tested on folded text).
const FR_WHEN = new RegExp([
  `apres[- ]demain`, `demain(?: matin| soir| apres[- ]midi)?`, `aujourd'hui`,
  `ce soir`, `ce matin`, `cet apres[- ]midi`, `cette nuit`,
  `(?:tous les|chaque) ${FR_JOUR}s?`, `tous les (?:jours|soirs|matins|mois)`, `toutes les semaines`, `chaque (?:jour|semaine|mois|soir|matin)`,
  `(?:ce |le )?${FR_JOUR}(?: prochain)?(?: matin| soir| apres[- ]midi)?`,
  `le \\d{1,2}(?:er)?(?: ${FR_MOIS})?(?: \\d{4})?`, `\\d{1,2}(?:er)? ${FR_MOIS}(?: \\d{4})?`,
  `dans \\d+ (?:jours?|heures?|minutes?)`, `la semaine prochaine`, `le mois prochain`,
  `(?:a|vers|pour) \\d{1,2}\\s*(?:h|heures?|:)\\s*\\d{0,2}(?: du (?:matin|soir)| de l'apres[- ]midi)?`,
  `(?:a|vers) (?:midi|minuit)`, `du matin`, `du soir`, `le matin`, `le soir`
].map(part => `(?<![a-z0-9])${part}(?![a-z0-9])`).join('|'), 'gi');

/** What the reminder is about, without the command and without the date and time. */
function frenchReminderTitle(text: string): string | undefined {
  const rest = matchFolded(FR_REMINDER_REST, text);
  if (!rest) return undefined;
  const title = replaceFolded(FR_WHEN, rest[1])
    .replace(/\s+/g, ' ')
    .replace(/^(?:\s*(?:de\s+|d'|que\s+|qu'|pour\s+|à\s+|,|:))+/i, '')
    .replace(/\s+(?:de|d'|et|,)\s*$/i, '')
    .replace(/^[\s,.:;'-]+|[\s,.:;?!-]+$/g, '')
    .trim();
  if (!isPlausibleTitle(title) || PLACEHOLDER_CONTENT.test(foldAccents(title))) return undefined;
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function frenchRepeat(folded: string): IntentEntities['repeat'] | undefined {
  if (/\b(?:tous les (?:jours|soirs|matins)|chaque (?:jour|soir|matin)|quotidien(?:nement)?)\b/i.test(folded)) return 'daily';
  if (new RegExp(`\\b(?:toutes les semaines|chaque semaine|hebdomadaire|(?:tous les|chaque) ${FR_JOUR}s?)\\b`, 'i').test(folded)) return 'weekly';
  if (/\b(?:tous les mois|chaque mois|mensuel(?:lement)?)\b/i.test(folded)) return 'monthly';
  return undefined;
}

/** "Rename my maths reminder to Algebra revision" -> which record, and its new name. */
function renameParts(text: string): { selector: string; newTitle: string } | null {
  const parts = matchFolded(/^(.*?\b(?:rename|renomme[rz]?)\b.*?)\s+(?:to|as|en)\s+["'«]?\s*(.+?)["'»]?[\s.!]*$/i, text);
  if (!parts) return null;
  const newTitle = parts[2].trim();
  return isPlausibleTitle(newTitle) ? { selector: parts[1], newTitle } : null;
}

/** The part of a planning request that lists the work: what follows "Organise my day: …". */
function planBody(text: string): string {
  // A clock time such as "8:30" is not a separator.
  const split = text.match(/^(.*?\D)\s*:(?!\d)\s*(.+)$/s);
  if (split && P.planGenerate.test(foldAccents(split[1]))) return split[2];
  return text;
}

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

/**
 * Deterministic classification. Command grammar alone is not enough to act: "I should plan
 * my week at some point" contains "plan my week", but it is the student thinking aloud, not
 * an instruction to Xena. An operation is reported as explicitly requested only when the
 * sentence is also phrased as a request (imperative, "can you…", "please…", "remind me…").
 * Otherwise it is a mention: Xena may offer to do it, and does nothing until told to.
 */
export function heuristicClassify(text: string, state: ConversationState, now: ZonedNow): IntentResult {
  const result = classifyByGrammar(text, state, now);
  if (!result.explicitActionRequested || !MUTATING_INTENTS.has(result.intent)) return result;
  if (hasExplicitRequestMarker(text)) return result;
  // A bare time or date right after an operation carries no verb at all, by nature.
  if (handledInPreviousTurn(state) && isBareWhenExpression(text)) return result;
  return {
    ...result,
    explicitActionRequested: false,
    confidence: Math.min(result.confidence, 0.6),
    reasoningSummary: 'Mentions an operation without asking Xena to perform it.'
  };
}

// Where a second command starts inside one message: "… and save in my vault that …",
// "… puis rappelle-moi …". Only a break followed by a command verb counts, so "bread and
// milk" or "study maths and write my essay" are never cut.
const CLAUSE_BREAK = new RegExp(
  `(?:\\s*[.;]\\s+|\\s*,\\s*(?:(?:and then|and also|and|then|et aussi|et|puis)\\s+)?|\\s+(?:and then|and also|and|then|et aussi|et|puis)\\s+)` +
  `(?=(?:please\\s+|also\\s+)?(?:${ACTION_VERBS_EN}|${ACTION_VERBS_FR})\\b)`, 'gi');

/** "Register X on Sunday and save in my vault that Y" -> its two commands. */
export function splitCommands(text: string): string[] {
  const source = nfc(text.trim());
  const parts: string[] = [];
  let last = 0;
  for (const match of foldAccents(source).matchAll(CLAUSE_BREAK)) {
    if (!match.index) continue;
    parts.push(source.slice(last, match.index));
    last = match.index + match[0].length;
  }
  parts.push(source.slice(last));
  return parts.map(part => part.trim()).filter(part => part.length > 0);
}

/**
 * Deterministic classification of a whole message, which may hold several commands
 * ("Register Majestical Night on Sunday at 3 PM and save in my vault that the tickets are
 * in my desk drawer"). It is treated as several only when EVERY part is, on its own, an
 * explicit command; otherwise the message is read as one. A planning request with its list
 * of tasks is always one request.
 */
export function classifyCommands(text: string, state: ConversationState, now: ZonedNow): IntentResult {
  const whole = heuristicClassify(text, state, now);
  if (whole.intent === 'generate_plan' || whole.intent === 'update_plan') return whole;
  const clauses = splitCommands(text);
  if (clauses.length < 2 || clauses.length > 4) return whole;
  const parts = clauses.map(clause => heuristicClassify(clause, state, now));
  const allCommands = parts.every(part => part.explicitActionRequested && part.intent !== 'conversation' && part.intent !== 'general_question');
  if (!allCommands) return whole;
  const [first, ...rest] = parts;
  return {
    ...first,
    complexity: 'moderate',
    additionalActions: rest.slice(0, 3).map(part => ({ intent: part.intent, explicit: true, entities: part.entities })),
    reasoningSummary: `${parts.length} explicit commands in one message.`
  };
}

function classifyByGrammar(text: string, state: ConversationState, now: ZonedNow): IntentResult {
  // Spoken clock times are rewritten to digits, and a correction made within the utterance
  // ("tomorrow… actually no, Friday") is resolved, once, for every parser used below.
  const trimmed = nfc(resolveSelfCorrection(spokenTimeToDigits(text.trim()))
    // "à 9 heures" / "vers 18 heures 30" are clock times ("pendant 2 heures" is a duration).
    .replace(/(?<![A-Za-zÀ-ÿ])([àa]|vers)\s+(\d{1,2})\s*heures?(?:\s*(\d{2}))?(?![A-Za-zÀ-ÿ\d])/gi, (_m, prep: string, h: string, min?: string) => `${prep} ${h}h${min || ''}`)
    // "around 10 in the morning" is a time; "about 3 hours" is not.
    .replace(/\b(?:around|about|approximately|roughly|vers|environ)\s+(?=\d{1,2}(?::\d{2}|h\d{0,2}\b|\s*(?:am|pm|a\.m|p\.m|in the (?:morning|afternoon|evening)|at night|o'clock|du (?:matin|soir))))/gi, 'at '));
  // Patterns are tested on `folded` (same length, no accents); values are cut from `trimmed`.
  const folded = foldAccents(trimmed);
  const language = detectLanguage(trimmed);
  const isQuestion = /\?\s*$/.test(folded)
    || /^(?:what|when|where|who|why|how|which|is|are|do|does|did|can|could|should|would|will|qu'|quoi|quand|qui|pourquoi|comment|quels?|quelles?|est[- ]ce)\b/i.test(folded)
    || /^où(?![A-Za-zÀ-ÿ])/i.test(trimmed); // "où" (where), not "ou" (or)
  // "Can you create reminders?" asks what Xena is able to do. "Can you remind me…?" and
  // "Can you set a reminder for 5 PM?" are polite requests: they name the student or a time.
  const isCapabilityQuestion = P.capabilityQuestion.test(folded)
    && !/\b(?:me|my|mine|us|our|moi|mon|ma|mes|nous)\b/i.test(folded)
    && !extractExplicitDateFromText(trimmed, now.wallClock).isExplicit
    && !extractTimeFromText(trimmed);

  // --- Vault ------------------------------------------------------------------------
  if (P.vaultRetrieve.test(folded)) {
    const about = matchFolded(/\b(?:about|regarding|concerning|on|for|sur|concernant|a propos de)\s+(.+?)[?.!\s]*$/i, trimmed);
    return base('vault_retrieve', true, { query: about ? about[1].trim() : undefined }, language, 0.9, 'Explicit request to recall saved information.');
  }
  if (P.vaultDelete.test(folded)) {
    return base('vault_delete', true, { targetTitle: targetWords(trimmed), query: targetWords(trimmed) }, language, 0.85, 'Explicit request to delete a Vault note.');
  }
  if (P.vaultUpdate.test(folded)) {
    // "Update my vault note about the locker: the code is 4417" — which note, and what it says now.
    const parts = matchFolded(/^(.*?)\s*:\s*(.+)$/, trimmed)
      || matchFolded(/^(.*?)\s+(?:to say|pour dire)\s+(?:that\s+|que\s+)?(.+)$/i, trimmed)
      || matchFolded(/^(.*\b(?:vault|note|coffre)\b.*?)\s+(?:to|en)\s+(.+)$/i, trimmed);
    const content = parts ? parts[2].replace(/[\s.!]+$/, '').trim() : '';
    return base('vault_update', true, {
      targetTitle: targetWords(parts ? parts[1] : trimmed),
      content: content.length >= 2 ? content : undefined
    }, language, 0.75, 'Explicit request to change a Vault note.');
  }
  if (P.vaultSave.test(folded) && !isQuestion) {
    const vaultMarker = trimmed
      .replace(/^(?:please\s+)?(?:remember|save|store|keep|put|note|add|record)\s+(?:this|that|it)?\s*(?:in|to|into)\s+(?:my\s+|the\s+)?vault\s*[:,\-]?\s*/i, '')
      .replace(/\s*(?:in|to|into)\s+(?:my\s+|the\s+)?vault\s*[.!]?$/i, '')
      .replace(/^(?:retiens|souviens[- ]toi)\s+(?:que|de)\s+/i, '')
      .replace(/\s*dans\s+(?:mon|le)\s+(?:coffre|vault)\s*[.!]?$/i, '');
    const extracted = extractVaultContent(vaultMarker);
    // "Save something in my vault" names no content: Xena must ask what, not store "something".
    const content = extracted.content && !PLACEHOLDER_CONTENT.test(foldAccents(extracted.content.trim())) ? extracted.content.trim() : undefined;
    return base('vault_save', true, { content }, language, 0.9, 'Explicit request to keep information in the Vault.');
  }

  // --- Read-only lookups --------------------------------------------------------------
  if (P.reminderList.test(folded) && isQuestion || /^(?:show|list|view|display|montre|affiche|liste)\b[^.?!]*\b(?:reminders?|rappels?)\b/i.test(folded)) {
    return base('list_reminders', true, { ...dateEntity(trimmed, now) }, language, 0.85, 'Request to see existing reminders.');
  }
  if (P.eventList.test(folded) && isQuestion || /^(?:show|list|view|display|montre|affiche|liste)\b[^.?!]*\b(?:events?|[ée]v[ée]nements?)\b/i.test(folded)) {
    return base('list_events', true, { ...dateEntity(trimmed, now) }, language, 0.85, 'Request to see existing events.');
  }
  if (P.studyQuery.test(folded)) {
    return base('study_tracking_query', true, { query: trimmed }, language, 0.8, 'Question about recorded study data.');
  }

  // --- Reminders ----------------------------------------------------------------------
  if (P.reminderDelete.test(folded)) {
    const when = dateEntity(trimmed, now);
    return base('delete_reminder', true, { targetTitle: targetWords(trimmed), targetDate: when.date, targetReference: targetWords(trimmed) ? 'named' : undefined }, language, 0.88, 'Explicit request to delete a reminder.');
  }
  if (P.reminderUpdate.test(folded)) {
    const rename = renameParts(trimmed);
    if (rename) {
      const title = targetWords(rename.selector);
      return base('update_reminder', true, { newTitle: rename.newTitle, targetTitle: title, targetReference: title ? 'named' : undefined }, language, 0.85, 'Explicit request to rename a reminder.');
    }
    const { selector, change } = splitUpdate(trimmed);
    const selectorDate = selector !== change ? dateEntity(selector, now).date : undefined;
    const title = targetWords(selector);
    return base('update_reminder', true, {
      ...dateEntity(change, now), ...timeEntity(change),
      targetTitle: title, targetDate: selectorDate, targetReference: title ? 'named' : undefined
    }, language, 0.85, 'Explicit request to change a reminder.');
  }
  if (P.reminderCreate.test(folded) && !isCapabilityQuestion) {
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
    if (FR_REMINDER_COMMAND.test(folded)) {
      // A French command: the English parser's title and date cannot be trusted.
      entities.title = frenchReminderTitle(trimmed);
      if (!entities.date) Object.assign(entities, dateEntity(trimmed, now));
      if (!entities.time && entities.ambiguousHour === undefined) Object.assign(entities, timeEntity(trimmed));
      const repeat = frenchRepeat(folded);
      if (repeat) entities.repeat = repeat;
    }
    const offsets = extractNotificationOffsets(trimmed);
    if (offsets.length) entities.notificationOffsetsMinutes = offsets;
    if (!entities.date) {
      const impossible = unresolvedDateExpression(trimmed, now.wallClock);
      if (impossible) {
        entities.unresolvedDate = impossible;
        // "Study on February 30th" -> "Study": the impossible date is not part of the task.
        const cleaned = (entities.title || '').replace(new RegExp(`\\s*(?:on|for|by|le|pour)?\\s*${impossible.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`, 'i'), '').trim();
        entities.title = isPlausibleTitle(cleaned) ? cleaned : entities.title;
      }
    }
    return base('create_reminder', true, entities, language, 0.92, 'Explicit reminder command.');
  }

  // --- Events -------------------------------------------------------------------------
  if (P.eventDelete.test(folded)) {
    const when = dateEntity(trimmed, now);
    return base('delete_event', true, { targetTitle: targetWords(trimmed), targetDate: when.date, targetReference: targetWords(trimmed) ? 'named' : undefined }, language, 0.88, 'Explicit request to delete an event.');
  }
  if (P.eventUpdate.test(folded)) {
    const rename = renameParts(trimmed);
    if (rename) {
      const title = targetWords(rename.selector);
      return base('update_event', true, { newTitle: rename.newTitle, targetTitle: title, targetReference: title ? 'named' : undefined }, language, 0.85, 'Explicit request to rename an event.');
    }
    const { selector, change } = splitUpdate(trimmed);
    const title = targetWords(selector);
    return base('update_event', true, {
      ...dateEntity(change, now), ...timeEntity(change),
      targetTitle: title, targetReference: title ? 'named' : undefined
    }, language, 0.85, 'Explicit request to change an event.');
  }
  if (P.eventCreate.test(folded) && !isQuestion) {
    const entities = eventEntities(trimmed, now);
    const offsets = extractNotificationOffsets(trimmed);
    if (offsets.length) entities.notificationOffsetsMinutes = offsets;
    return base('create_event', true, entities, language, 0.9, 'Explicit event registration command.');
  }

  // --- Planning -----------------------------------------------------------------------
  // "Why did you suggest that schedule?" explains the existing plan; it never builds a new one.
  if (/\b(?:why|explain|how come|pourquoi|explique)\b[^.!]*\b(?:plan|schedule|planning|programme|order|that way|comme [çc]a)\b/i.test(folded) && (state.last_kind === 'plan' || /\b(?:plan|schedule|planning|programme)\b/i.test(folded))) {
    return base('retrieve_plan', true, { ...dateEntity(trimmed, now), query: 'explain' }, language, 0.8, 'Asks for the reasoning behind the existing plan.');
  }
  // A relative edit to the plan just discussed: "make the second activity shorter…".
  if (state.last_kind === 'plan' &&
      /\b(?:activity|activities|task|block|session|one|activit[ée]s?|t[âa]che|bloc)\b/i.test(folded) &&
      /\b(?:shorter|longer|more time|less time|extend|shorten|reduce|swap|plus court|plus long|plus de temps|moins de temps)\b/i.test(folded)) {
    return base('update_plan', true, { query: trimmed }, language, 0.8, 'Relative edit to the plan just discussed.');
  }
  // "What's my plan for tomorrow?" asks to see the plan. Only a verb of making asks for a new one.
  if (P.planRetrieve.test(folded) && !/\b(?:make|create|generate|build|give me|draw up|prepare|organi[sz]e|arrange|structure|fais|cree|genere|planifie|organise)\b/i.test(folded)) {
    return base('retrieve_plan', true, { ...dateEntity(trimmed, now) }, language, 0.8, 'Request to see a saved plan.');
  }
  if (P.planUpdate.test(folded) && !/\b(?:make|create|generate|build|fais|cr[ée]e|g[ée]n[èe]re)\b/i.test(folded)) {
    return base('update_plan', true, { ...dateEntity(trimmed, now), query: trimmed }, language, 0.7, 'Request to change a saved plan.');
  }
  if (P.planGenerate.test(folded) && !isCapabilityQuestion) {
    const when = dateEntity(trimmed, now);
    const date = when.date || now.date;
    const body = planBody(trimmed);
    let tasks = planTasks(body, date);
    // Without a list of work, the request itself ("plan my revision for tomorrow") is not a task.
    if (body === trimmed) tasks = tasks.filter(task => !P.planGenerate.test(foldAccents(task.title)));
    const result = base('generate_plan', true, { ...when, tasks: tasks.length ? tasks : undefined, ...availability(trimmed) }, language, 0.88, 'Explicit request to organise a schedule.');
    result.complexity = tasks.length >= 5 ? 'complex' : tasks.length >= 2 ? 'moderate' : 'simple';
    return result;
  }

  // --- A bare time or date right after Xena handled a reminder or event -------------------
  // "It's called Majestical Night" -> registered for Friday -> "At 8 PM": a detail of that event.
  if (handledInPreviousTurn(state) && isBareWhenExpression(trimmed)) {
    const entities: IntentEntities = { ...dateEntity(trimmed, now), ...timeEntity(trimmed), targetReference: 'last' };
    if (entities.date || entities.time || entities.ambiguousHour !== undefined) {
      return base(state.last_kind === 'reminder' ? 'update_reminder' : 'update_event', true, entities, language, 0.8, 'A bare time or date right after the record was handled.');
    }
  }

  // --- Correction of the record just handled -------------------------------------------
  if (P.correction.test(folded) && state.last_kind && (state.last_kind === 'reminder' || state.last_kind === 'event')) {
    const entities: IntentEntities = { ...dateEntity(trimmed, now), ...timeEntity(trimmed), targetReference: 'last' };
    if (entities.date || entities.time || entities.ambiguousHour !== undefined) {
      return base(state.last_kind === 'reminder' ? 'update_reminder' : 'update_event', true, entities, language, 0.8, 'Correction of the item just handled.');
    }
  }

  // --- Mention without a request: a candidate Xena may OFFER, never execute --------------
  const vaultMention = matchFolded(P.vaultMention, trimmed);
  if (vaultMention && !isQuestion) {
    const content = (vaultMention[1] || vaultMention[2] || '').replace(/[.!\s]+$/, '').trim();
    if (content.length >= 6) {
      return base('vault_save', false, { content }, language, 0.6, 'The student said they need to remember something but did not ask Xena to save it.');
    }
  }
  if (P.eventMention.test(folded) && !isQuestion) {
    const { title, date, time } = eventEntities(trimmed, now);
    if (date) {
      return base('create_event', false, { title, date, time }, language, 0.6, 'The student mentioned an event but did not ask to register it.');
    }
  }

  return base(isQuestion ? 'general_question' : 'conversation', false, {}, language, 0.7, 'No explicit application command.');
}
