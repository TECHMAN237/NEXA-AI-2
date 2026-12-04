/**
 * Accent folding for pattern matching.
 *
 * JavaScript's `\b` only knows ASCII word characters, so it does not see a boundary next to
 * an accented letter: `/\bévénement\b/` never matches "un événement", and `/créé\b/` never
 * matches "j'ai créé un rappel". Patterns written for French therefore silently fail on
 * real French text. Matching against a folded copy ("evenement", "cree") makes `\b` behave,
 * while everything shown to the student is still cut from the original text.
 */

/**
 * Removes diacritics. For NFC input the result has exactly the same length, so an index
 * into the folded text is the same index into the original.
 */
export function foldAccents(text: string): string {
  return (text || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

/** NFC-normalises once, so `foldAccents(nfc(text))` keeps positions aligned with `nfc(text)`. */
export function nfc(text: string): string {
  return (text || '').normalize('NFC');
}

/**
 * Replaces every match of a (global) pattern found in the folded text, in the ORIGINAL
 * text. The rest of the original is returned untouched, accents included.
 */
export function replaceFolded(pattern: RegExp, original: string, replacement = ' '): string {
  const source = nfc(original);
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  let out = '';
  let last = 0;
  for (const match of foldAccents(source).matchAll(new RegExp(pattern.source, flags))) {
    out += source.slice(last, match.index) + replacement;
    last = (match.index ?? 0) + match[0].length;
  }
  return out + source.slice(last);
}

/**
 * Runs `pattern` on the folded text and returns the match with every capture group cut
 * from the ORIGINAL text (accents intact). Returns null when there is no match.
 */
export function matchFolded(pattern: RegExp, original: string): string[] | null {
  const source = nfc(original);
  const flags = pattern.flags.includes('d') ? pattern.flags : `${pattern.flags}d`;
  const match = new RegExp(pattern.source, flags.replace('g', '')).exec(foldAccents(source)) as
    (RegExpExecArray & { indices?: Array<[number, number] | undefined> }) | null;
  if (!match) return null;
  return Array.from(match, (_group, index) => {
    const span = match.indices?.[index];
    return span ? source.slice(span[0], span[1]) : '';
  });
}
