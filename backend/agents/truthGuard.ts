import { foldAccents } from '../utils/textFold.js';

/**
 * Truthfulness guard.
 *
 * Xena may only say an operation happened when a backend tool confirmed it. Prompts ask for
 * that; this guard enforces it. It detects first-person claims of a completed record
 * operation ("I've set a reminder…", "J'ai enregistré l'événement…") so a reply produced in
 * a turn where nothing was written can be corrected before it reaches the student.
 *
 * Patterns are tested on accent-folded text: `\b` does not see a boundary next to "é", so
 * "j'ai créé un rappel" would otherwise slip through unnoticed.
 */

const NOUNS_EN = '(?:reminder|reminders|event|events|vault|plan|schedule|calendar|alarm|note|appointment|meeting)';
const VERBS_EN = '(?:set|created|scheduled|saved|added|registered|deleted|removed|updated|moved|rescheduled|cancelled|canceled|stored|noted|booked|logged|recorded|put)';
const NOUNS_FR = '(?:rappel|rappels|evenement|evenements|coffre|plan|planning|calendrier|agenda|note|alarme|rendez-vous)';
const VERBS_FR = '(?:cree+|programmee?|enregistree?|ajoutee?|supprimee?|modifiee?|deplacee?|notee?|mis|mise|planifiee?|sauvegardee?|annulee?|reportee?|decalee?)';

const CLAIM_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:i(?:'ve| have)(?:\\s+(?:just|now|already|also|gone ahead and))?|i just|i went ahead and|i(?:'ll| will) now)\\s+${VERBS_EN}\\b[^.?!\\n]{0,90}\\b${NOUNS_EN}\\b`, 'i'),
  new RegExp(`\\b(?:your|the|that|this)\\s+${NOUNS_EN}\\b[^.?!\\n]{0,40}\\b(?:has been|have been|is now|are now|was|were)\\s+${VERBS_EN}\\b`, 'i'),
  new RegExp(`\\b(?:done|all set|got it|okay|ok|sure)[\\s,!.—–-]+(?:i(?:'ve| have)|your\\s+${NOUNS_EN}\\s+is)\\b[^.?!\\n]{0,60}\\b(?:${VERBS_EN}|set)\\b`, 'i'),
  new RegExp(`\\b${NOUNS_EN}\\s+(?:set|created|saved|scheduled|registered|added)\\s+(?:for|at|on)\\b`, 'i'),
  new RegExp(`\\b(?:j'ai|je viens d['e]\\s*|c'est fait[\\s,!.—–-]+j'ai)\\s*(?:bien\\s+|deja\\s+)?${VERBS_FR}\\b[^.?!\\n]{0,90}\\b${NOUNS_FR}\\b`, 'i'),
  new RegExp(`\\b(?:ton|ta|votre|le|la|l')\\s*${NOUNS_FR}\\b[^.?!\\n]{0,40}\\b(?:a ete|est (?:maintenant |bien |desormais )?)\\s*${VERBS_FR}\\b`, 'i'),
  new RegExp(`\\bje viens d['e]\\s*(?:creer|programmer|enregistrer|ajouter|supprimer|modifier|deplacer|noter|mettre|planifier|sauvegarder|annuler)\\b[^.?!\\n]{0,90}\\b${NOUNS_FR}\\b`, 'i'),
  new RegExp(`\\b${NOUNS_FR}\\s+(?:cree+|programmee?|enregistree?|ajoutee?)\\s+(?:pour|a|le|demain|ce)\\b`, 'i')
];

/** True when the text claims a reminder/event/plan/Vault operation was carried out. */
export function claimsCompletedAction(text: string): boolean {
  if (!text) return false;
  const folded = foldAccents(text);
  return CLAIM_PATTERNS.some(pattern => pattern.test(folded));
}

/**
 * Removes the sentences that claim a completed operation and returns what is left ('' when
 * nothing else was said). Used when the reply has not been shown yet, so the false claim
 * never reaches the student at all.
 */
export function stripCompletedActionClaims(text: string): string {
  const sentences = text.split(/(?<=[.!?…])\s+|\n+/).map(s => s.trim()).filter(Boolean);
  return sentences.filter(sentence => !claimsCompletedAction(sentence)).join(' ').trim();
}

/**
 * What Xena says instead of (or after) a claim it had no right to make. `standalone` is the
 * wording used when the claim was the whole reply and has been removed.
 */
export function honestyCorrection(language: string, standalone = false): string {
  const french = (language || '').toLowerCase().startsWith('fr');
  if (standalone) {
    return french
      ? 'Je n\'ai encore rien enregistré ni modifié. Dis-moi si tu veux que je le fasse.'
      : 'I haven\'t saved or changed anything yet. Tell me if you\'d like me to.';
  }
  return french
    ? 'Pour être claire : je n\'ai encore rien enregistré ni modifié. Dis-moi si tu veux que je le fasse.'
    : 'To be clear: I haven\'t saved or changed anything yet. Tell me if you\'d like me to.';
}
