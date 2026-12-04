/**
 * Lightweight lexical relevance scoring (English + French).
 *
 * Context retrieval for Xena works on a single student's records — tens to a few hundred
 * short items. Token-overlap scoring over that set is fast, deterministic and good enough;
 * a vector database would add infrastructure and latency without a measurable benefit at
 * this scale. If record volume grows, this module is the single place to swap in
 * embeddings.
 */

const STOPWORDS = new Set([
  // English
  'the', 'and', 'for', 'that', 'this', 'with', 'you', 'your', 'have', 'has', 'had', 'are', 'was', 'were', 'will',
  'what', 'when', 'where', 'which', 'who', 'how', 'why', 'did', 'does', 'can', 'could', 'would', 'should', 'about',
  'from', 'into', 'than', 'then', 'them', 'they', 'there', 'here', 'just', 'like', 'some', 'any', 'all', 'not',
  'but', 'out', 'get', 'got', 'its', 'our', 'mine', 'tell', 'ask', 'asked', 'please', 'want', 'need', 'make',
  'remember', 'remind', 'saved', 'save', 'told', 'know', 'show', 'give', 'something', 'thing', 'things',
  // French
  'les', 'des', 'une', 'que', 'qui', 'quoi', 'pour', 'dans', 'avec', 'sur', 'mon', 'mes', 'ton', 'tes', 'est',
  'sont', 'pas', 'plus', 'tout', 'tous', 'cette', 'ces', 'aux', 'par', 'comme', 'mais', 'donc', 'elle', 'ils',
  'nous', 'vous', 'moi', 'toi', 'quand', 'comment', 'quel', 'quelle', 'ai', 'as', 'avez', 'avoir', 'etre', 'être'
]);

export function tokenize(text: string): string[] {
  if (!text) return [];
  return text
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(token => token.length >= 3 && !STOPWORDS.has(token));
}

/** Crude stemmer: enough to match "applications" with "application", "exams" with "exam". */
function stem(token: string): string {
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('es')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s')) return token.slice(0, -1);
  return token;
}

export function relevanceScore(query: string, candidate: string): number {
  const queryTokens = new Set(tokenize(query).map(stem));
  if (queryTokens.size === 0) return 0;
  const candidateTokens = new Set(tokenize(candidate).map(stem));
  let hits = 0;
  for (const token of queryTokens) {
    if (candidateTokens.has(token)) hits++;
  }
  return hits / queryTokens.size;
}

export interface Scored<T> {
  item: T;
  score: number;
}

/** Items ordered by relevance to `query`; ties broken by the order given (pass newest first). */
export function rankByRelevance<T>(query: string, items: T[], toText: (item: T) => string): Array<Scored<T>> {
  return items
    .map((item, index) => ({ item, score: relevanceScore(query, toText(item)), index }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ item, score }) => ({ item, score }));
}
