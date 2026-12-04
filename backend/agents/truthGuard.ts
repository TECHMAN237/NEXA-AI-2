/**
 * Truthfulness guard.
 *
 * Xena may only say an operation happened when a backend tool confirmed it. Prompts ask for
 * that; this guard enforces it. It detects first-person claims of a completed record
 * operation ("I've set a reminder…", "J'ai enregistré l'événement…") so a reply produced in
 * a turn where nothing was written can be corrected before it reaches the student.
 */

const NOUNS_EN = '(?:reminder|reminders|event|events|vault|plan|schedule|calendar|alarm|note|appointment|meeting)';
const VERBS_EN = '(?:set|created|scheduled|saved|added|registered|deleted|removed|updated|moved|rescheduled|cancelled|canceled|stored|noted|booked|logged|recorded|put)';
const NOUNS_FR = '(?:rappel|rappels|[ée]v[ée]nement|[ée]v[ée]nements|coffre|plan|planning|calendrier|agenda|note|alarme|rendez-vous)';
const VERBS_FR = '(?:cr[ée][ée]e?|programm[ée]e?|enregistr[ée]e?|ajout[ée]e?|supprim[ée]e?|modifi[ée]e?|d[ée]plac[ée]e?|not[ée]e?|mis|planifi[ée]e?|sauvegard[ée]e?|annul[ée]e?)';

const CLAIM_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:i(?:'ve| have)(?:\\s+(?:just|now|already|also|gone ahead and))?|i just|i went ahead and|i(?:'ll| will) now)\\s+${VERBS_EN}\\b[^.?!\\n]{0,90}\\b${NOUNS_EN}\\b`, 'i'),
  new RegExp(`\\b(?:your|the|that|this)\\s+${NOUNS_EN}\\b[^.?!\\n]{0,40}\\b(?:has been|have been|is now|are now|was|were)\\s+${VERBS_EN}\\b`, 'i'),
  new RegExp(`\\b(?:done|all set|got it|okay|ok|sure)[\\s,!.—–-]+(?:i(?:'ve| have)|your\\s+${NOUNS_EN}\\s+is)\\b[^.?!\\n]{0,60}\\b(?:${VERBS_EN}|set)\\b`, 'i'),
  new RegExp(`\\b${NOUNS_EN}\\s+(?:set|created|saved|scheduled|registered|added)\\s+(?:for|at|on)\\b`, 'i'),
  new RegExp(`\\b(?:j'ai|je viens d['e]\\s*|c'est fait[\\s,!.—–-]+j'ai)\\s*(?:bien\\s+|d[ée]j[àa]\\s+)?${VERBS_FR}\\b[^.?!\\n]{0,90}\\b${NOUNS_FR}\\b`, 'i'),
  new RegExp(`\\b(?:ton|ta|votre|le|la|l')\\s*${NOUNS_FR}\\b[^.?!\\n]{0,40}\\b(?:a [ée]t[ée]|est (?:maintenant|bien)?)\\s*${VERBS_FR}\\b`, 'i')
];

/** True when the text claims a reminder/event/plan/Vault operation was carried out. */
export function claimsCompletedAction(text: string): boolean {
  if (!text) return false;
  return CLAIM_PATTERNS.some(pattern => pattern.test(text));
}

export function honestyCorrection(language: string): string {
  return (language || '').toLowerCase().startsWith('fr')
    ? 'Pour être claire : je n\'ai encore rien enregistré ni modifié. Dis-moi si tu veux que je le fasse.'
    : 'To be clear: I haven\'t saved or changed anything yet. Tell me if you\'d like me to.';
}
