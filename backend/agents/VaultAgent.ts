import { dbService } from '../server/db.js';
import type { AgentResult } from '../orchestration/types.js';
import type { MemoryVaultItem } from '../types/index.js';
import { extractVaultContent } from '../server/contextualNormalizer.js';
import { isPlaceholderContent } from './intentHeuristics.js';
import {
  AgentInput, Candidate, L, clarification, failure, legacyResult, optionList, resolveTarget, toOptions
} from './shared.js';

/**
 * Vault Agent — the student's explicit personal store. Only information the student asked
 * Xena to keep is written here, and the student stays in control of it (update, delete).
 * It is unrelated to conversation memory: summaries and learned preferences never land in
 * the Vault, and Vault content is never copied into them.
 */

const AGENT = 'vault' as const;

function candidates(input: AgentInput): Candidate[] {
  return dbService.getMemoryVaultItems(input.userId)
    .slice()
    .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
    .map(v => ({ id: v.id, title: `${v.title} ${v.content}`, label: v.title }));
}

async function save(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  let content = input.action.entities.content;
  if (!content && !input.pending) {
    // No model extraction available: fall back to the deterministic cleaner.
    const extracted = extractVaultContent(input.text).content.trim()
      .replace(/\s*(?:in|to|into)\s+(?:my\s+|the\s+)?vault\s*[.!]?$/i, '')
      .replace(/\s*dans\s+(?:mon|le)\s+(?:coffre|vault)\s*[.!]?$/i, '')
      .trim();
    // "Save something in my vault" gives nothing to keep: ask, never store the word "something".
    if (extracted && !isPlaceholderContent(extracted) && extracted.length < input.text.length) content = extracted;
  }
  if (content && isPlaceholderContent(content)) content = undefined;
  if (!content || content.length < 2) {
    const question = L(lang, 'What would you like me to keep in your Vault?', 'Que veux-tu que je garde dans ton coffre ?');
    return clarification(AGENT, input, {
      missing: ['content'], question,
      legacy: legacyResult('MEMORY_VAULT', 'MemoryVault', 'NO_OP', true, question, { pending: true, missingFields: ['content'] })
    });
  }

  const result = await input.tools.execute('save_vault_memory', {
    content,
    ...(input.action.entities.title ? { title: input.action.entities.title } : {})
  }, input.toolCtx);

  if (!result.ok) {
    const summary = L(lang, `I couldn't save that to your Vault (${result.error?.message}).`, `Je n'ai pas pu l'enregistrer dans ton coffre (${result.error?.message}).`);
    return failure(AGENT, 'vault_save', summary, [result], legacyResult('MEMORY_VAULT', 'MemoryVault', 'CREATE', false, summary, undefined, result.error?.message));
  }

  const item: MemoryVaultItem = result.data.item;
  const summary = result.duplicate
    ? L(lang, `That's already in your Vault: "${item.content}"`, `C'est déjà dans ton coffre : « ${item.content} »`)
    : L(lang, `Saved to your Vault: "${item.content}"`, `Enregistré dans ton coffre : « ${item.content} »`);
  return {
    agent: AGENT, intent: 'vault_save', outcome: 'completed', toolResults: [result], summary,
    facts: { saved: { title: item.title, content: item.content }, already_existed: Boolean(result.duplicate) },
    legacy: legacyResult('MEMORY_VAULT', 'MemoryVault', 'CREATE', true, summary, item)
  };
}

async function retrieve(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const query = input.action.entities.query || input.action.entities.targetTitle || '';
  let result = await input.tools.execute('search_vault_memory', { ...(query ? { query } : {}), limit: 6 }, input.toolCtx);
  if (!result.ok) {
    return failure(AGENT, 'vault_retrieve', L(lang, 'I couldn\'t open your Vault just now.', 'Je n\'ai pas pu ouvrir ton coffre pour le moment.'), [result]);
  }

  // No topic extracted (offline classification): try the student's own words as the query.
  if (!query && result.data.total_in_vault > 0) {
    const byWords = await input.tools.execute('search_vault_memory', { query: input.text, limit: 6 }, input.toolCtx);
    if (byWords.ok && byWords.data.items.length > 0) result = byWords;
  }

  const items: MemoryVaultItem[] = result.data.items;
  const total: number = result.data.total_in_vault;
  let summary: string;
  if (total === 0) {
    summary = L(lang, 'Your Vault is empty — you haven\'t asked me to keep anything yet.', 'Ton coffre est vide — tu ne m\'as encore rien demandé de garder.');
  } else if (items.length === 0) {
    summary = L(lang,
      `I don't have anything in your Vault about "${query}". You have ${total} other note${total > 1 ? 's' : ''} saved.`,
      `Je n'ai rien dans ton coffre à propos de « ${query} ». Tu as ${total} autre${total > 1 ? 's' : ''} note${total > 1 ? 's' : ''} enregistrée${total > 1 ? 's' : ''}.`);
  } else if (items.length === 1) {
    summary = L(lang, `Here's what you asked me to remember: "${items[0].content}"`, `Voici ce que tu m'as demandé de retenir : « ${items[0].content} »`);
  } else {
    const lines = items.map(v => input.channel === 'voice' ? v.content : `- ${v.content}`);
    const head = L(lang, 'Here\'s what you asked me to remember:', 'Voici ce que tu m\'as demandé de retenir :');
    summary = input.channel === 'voice' ? `${head} ${lines.join('; ')}.` : `${head}\n${lines.join('\n')}`;
  }

  return {
    agent: AGENT, intent: 'vault_retrieve', outcome: 'answered', toolResults: [result], summary,
    facts: { query: query || null, total_in_vault: total, notes: items.map(v => ({ title: v.title, content: v.content, saved_on: (v.created_at || '').slice(0, 10) })) },
    legacy: legacyResult('MEMORY_VAULT', 'MemoryVault', 'READ', true, summary, items)
  };
}

async function locate(input: AgentInput, verb: { en: string; fr: string }): Promise<{ target?: Candidate; via?: string; result?: AgentResult }> {
  const { lang } = input;
  const all = candidates(input);
  const entities = { ...input.action.entities, targetTitle: input.action.entities.targetTitle || input.action.entities.query };
  const resolution = resolveTarget({
    candidates: all, entities, text: input.text,
    lastRefId: input.ctx.state.last_refs.vault?.id, pending: input.pending
  });
  if (resolution.status === 'found') return { target: resolution.candidate, via: resolution.via };
  if (resolution.status === 'ambiguous') {
    const question = L(lang, `Which Vault note should I ${verb.en}?`, `Quelle note du coffre dois-je ${verb.fr} ?`) + '\n' + optionList(resolution.options);
    return { result: clarification(AGENT, input, { missing: ['target'], question, options: toOptions(resolution.options) }) };
  }
  const summary = all.length === 0
    ? L(lang, 'Your Vault is empty.', 'Ton coffre est vide.')
    : L(lang, 'I couldn\'t find that note in your Vault.', 'Je n\'ai pas trouvé cette note dans ton coffre.');
  return { result: { agent: AGENT, intent: input.action.intent, outcome: 'not_found', toolResults: [], summary } };
}

async function update(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const located = await locate(input, { en: 'update', fr: 'modifier' });
  if (!located.target) return located.result!;
  const content = input.action.entities.content;
  const title = input.action.entities.newTitle;
  if (!content && !title) {
    return clarification(AGENT, input, {
      missing: ['content'], targetId: located.target.id,
      question: L(lang, `What should the note "${located.target.label}" say now?`, `Que doit dire la note « ${located.target.label} » maintenant ?`)
    });
  }
  const result = await input.tools.execute('update_vault_memory', {
    id: located.target.id, ...(content ? { content } : {}), ...(title ? { title } : {})
  }, input.toolCtx);
  if (!result.ok) {
    return failure(AGENT, 'vault_update', L(lang, `I couldn't update that note (${result.error?.message}).`, `Je n'ai pas pu modifier cette note (${result.error?.message}).`), [result]);
  }
  const item: MemoryVaultItem = result.data.item;
  const summary = L(lang, `Updated your Vault note: "${item.content}"`, `Ta note du coffre est mise à jour : « ${item.content} »`);
  return {
    agent: AGENT, intent: 'vault_update', outcome: 'completed', toolResults: [result], summary,
    facts: { updated: { title: item.title, content: item.content } },
    legacy: legacyResult('MEMORY_VAULT', 'MemoryVault', 'UPDATE', true, summary, item)
  };
}

async function remove(input: AgentInput): Promise<AgentResult> {
  const { lang } = input;
  const located = await locate(input, { en: 'delete', fr: 'supprimer' });
  if (!located.target) return located.result!;
  // A Vault note is permanent personal information: an inferred target is confirmed first.
  if ((located.via === 'last' || located.via === 'only') && !input.pending) {
    return clarification(AGENT, input, {
      kind: 'confirmation', missing: [], targetId: located.target.id,
      question: L(lang, `Delete the Vault note "${located.target.label}"?`, `Supprimer la note « ${located.target.label} » du coffre ?`)
    });
  }
  const result = await input.tools.execute('delete_vault_memory', { id: located.target.id }, input.toolCtx);
  if (!result.ok) {
    return failure(AGENT, 'vault_delete', L(lang, `I couldn't delete that note (${result.error?.message}).`, `Je n'ai pas pu supprimer cette note (${result.error?.message}).`), [result]);
  }
  const summary = L(lang, `Deleted the Vault note "${located.target.label}".`, `La note « ${located.target.label} » est supprimée du coffre.`);
  return {
    agent: AGENT, intent: 'vault_delete', outcome: 'completed', toolResults: [result], summary,
    facts: { deleted: { title: located.target.label } },
    legacy: legacyResult('MEMORY_VAULT', 'MemoryVault', 'DELETE', true, summary, { deletedId: located.target.id })
  };
}

export const vaultAgent = {
  name: AGENT,
  async handle(input: AgentInput): Promise<AgentResult> {
    switch (input.action.intent) {
      case 'vault_save': return save(input);
      case 'vault_retrieve': return retrieve(input);
      case 'vault_update': return update(input);
      case 'vault_delete': return remove(input);
      default:
        return failure(AGENT, input.action.intent, 'Unsupported Vault operation.');
    }
  }
};
