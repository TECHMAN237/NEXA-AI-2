import { dbService } from '../server/db.js';
import { relevanceScore, tokenize } from './relevance.js';

/**
 * Historical retrieval — Layer F of the context model.
 *
 * Finds things the student said earlier — in previous conversations, or in this one before
 * the short-term window — that help understand the CURRENT message. It is deliberately
 * conservative: a passage is only retrieved when the message looks back ("last time",
 * "what did I say about…") or asks a question, and when the passage is strongly related.
 * Sharing a word is not enough.
 *
 * Ranking combines lexical relevance, recency and the active topic. Only the student's own
 * messages are candidates, and only this user's.
 */

export interface HistoricalSnippet {
  text: string;
  date: string;
  score: number;
  sameConversation: boolean;
}

const LOOKS_BACK = /\b(?:earlier|before|last time|previously|the other day|yesterday|last week|remember when|did i (?:say|tell|mention)|what did i (?:say|tell|mention)|you (?:told|said|mentioned)|we (?:talked|discussed|spoke)|as i (?:said|mentioned)|again|la derni[èe]re fois|tout [àa] l'heure|l'autre jour|hier|avant|d[ée]j[àa] dit|on avait dit|tu m'avais dit|comme je (?:te )?(?:le )?disais)\b/i;

const MIN_RELEVANCE = 0.5;
const MAX_SNIPPETS = 3;

export function retrieveHistoricalContext(params: {
  userId: string;
  conversationId: string;
  query: string;
  /** Ids of messages already in the short-term window (never retrieved twice). */
  windowMessageIds: Set<string>;
  activeTopic?: string;
}): HistoricalSnippet[] {
  const { userId, conversationId, query } = params;
  const queryTokens = tokenize(query);
  const looksBack = LOOKS_BACK.test(query);
  const isQuestion = /\?\s*$/.test(query.trim());
  if (queryTokens.length < 2 || (!looksBack && !isQuestion)) return [];

  const db = dbService.getDb();
  const ownConversations = new Set(db.conversations.filter(c => c.user_id === userId).map(c => c.id));
  const candidates = db.messages.filter(m =>
    ownConversations.has(m.conversation_id) &&
    m.sender === 'user' &&
    !params.windowMessageIds.has(m.id) &&
    typeof m.text === 'string' && m.text.length >= 15 &&
    m.text.trim() !== query.trim()
  );
  if (candidates.length === 0) return [];

  const newest = Math.max(...candidates.map(m => new Date(m.created_at || 0).getTime()));
  const oldest = Math.min(...candidates.map(m => new Date(m.created_at || 0).getTime()));
  const span = Math.max(1, newest - oldest);

  const scored: HistoricalSnippet[] = [];
  for (const message of candidates) {
    const relevance = relevanceScore(query, message.text);
    // At least two of the question's content words must appear, and half of them overall.
    const overlap = Math.round(relevance * new Set(queryTokens).size);
    if (relevance < MIN_RELEVANCE || overlap < 2) continue;
    const recency = (new Date(message.created_at || 0).getTime() - oldest) / span;
    const topic = params.activeTopic ? Math.min(1, relevanceScore(params.activeTopic, message.text) * 2) : 0;
    scored.push({
      text: message.text.length > 240 ? message.text.slice(0, 239) + '…' : message.text,
      date: (message.created_at || '').slice(0, 10),
      score: 0.7 * relevance + 0.2 * recency + 0.1 * topic,
      sameConversation: message.conversation_id === conversationId
    });
  }

  const seen = new Set<string>();
  return scored
    .sort((a, b) => b.score - a.score)
    .filter(snippet => {
      const key = snippet.text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_SNIPPETS);
}
