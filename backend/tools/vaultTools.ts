import { z } from 'zod';
import { dbService } from '../server/db.js';
import type { MemoryVaultItem } from '../types/index.js';
import { ToolDefinition, ToolError } from './ToolRegistry.js';
import { clip, idField, normalizeText } from './shared.js';
import { rankByRelevance } from '../memory/relevance.js';

/**
 * Vault tools. The Vault holds only what the student explicitly asked Xena to keep. It is
 * separate from conversational memory (rolling summaries) and from learned preferences
 * (`memories`): nothing is written here unless a vault_save was explicitly requested.
 */

const CATEGORIES = ['Personal', 'Location', 'Ideas', 'Work', 'Credentials', 'General'] as const;

const VaultRecord = z.looseObject({
  id: z.string(),
  title: z.string(),
  content: z.string()
});

function ownedItem(userId: string, id: string): MemoryVaultItem {
  const item = (dbService.getDb().memory_vault || []).find(v => v.id === id && v.user_id === userId);
  if (!item) throw new ToolError('not_found', 'Vault note not found');
  return item;
}

function inferCategory(text: string): typeof CATEGORIES[number] {
  const lower = text.toLowerCase();
  if (/\b(password|passcode|pin\b|login|credential|mot de passe)\b/.test(lower)) return 'Credentials';
  if (/\b(parked|drawer|shelf|locker|is in|is inside|keys?|located|address|room\s+\w+)\b/.test(lower)) return 'Location';
  if (/\b(idea|concept|startup|project idea|brainstorm)\b/.test(lower)) return 'Ideas';
  if (/\b(coordinator|supervisor|professor|lecturer|department|internship|application|submit|deadline|exam|course|assignment)\b/.test(lower)) return 'Work';
  return 'Personal';
}

function deriveTitle(content: string): string {
  const words = content.replace(/[.!?]+$/, '').split(/\s+/).filter(Boolean);
  const title = words.slice(0, 7).join(' ');
  return clip(title.charAt(0).toUpperCase() + title.slice(1), 80) || 'Saved note';
}

const saveVaultMemory: ToolDefinition = {
  name: 'save_vault_memory',
  description: 'Store a piece of information the student explicitly asked Xena to remember in their Vault.',
  kind: 'write',
  inputSchema: z.object({
    content: z.string().trim().min(1).max(4000),
    title: z.string().trim().max(120).optional(),
    category: z.enum(CATEGORIES).optional(),
    tags: z.array(z.string().max(40)).max(12).optional()
  }),
  outputSchema: z.object({ item: VaultRecord }),
  handler(input, ctx) {
    const content = input.content.trim();
    const existing = dbService.getMemoryVaultItems(ctx.userId).find(v => normalizeText(v.content) === normalizeText(content));
    if (existing) {
      return { data: { item: existing }, duplicate: true, recordId: existing.id, recordKind: 'vault' };
    }

    const item = dbService.createMemoryVaultItem(ctx.userId, {
      title: input.title?.trim() || deriveTitle(content),
      content,
      category: input.category || inferCategory(content),
      tags: input.tags || []
    });
    if (!dbService.getMemoryVaultItems(ctx.userId).some(v => v.id === item.id)) {
      throw new ToolError('internal_error', 'The Vault note could not be saved');
    }

    // The activity entry records THAT something was saved, never WHAT.
    dbService.createNotificationHistory(ctx.userId, {
      type: 'MEMORY_VAULT',
      title: `Saved Vault Note: "${item.title}"`,
      description: 'Information saved in your Memory Vault.',
      source_id: item.id,
      status: 'completed',
      metadata: { category: item.category }
    });
    return { data: { item }, recordId: item.id, recordKind: 'vault' };
  }
};

const searchVaultMemory: ToolDefinition = {
  name: 'search_vault_memory',
  description: 'Search the student\'s Vault. With a query, returns the best-matching notes; without one, the most recent notes.',
  kind: 'read',
  inputSchema: z.object({
    query: z.string().max(300).optional(),
    limit: z.number().int().min(1).max(20).optional()
  }),
  outputSchema: z.object({
    items: z.array(VaultRecord),
    total_in_vault: z.number(),
    matched_by: z.enum(['relevance', 'recency'])
  }),
  handler(input, ctx) {
    const all = dbService.getMemoryVaultItems(ctx.userId)
      .slice()
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime());
    const limit = input.limit || 5;
    const query = (input.query || '').trim();

    if (query) {
      const ranked = rankByRelevance(query, all, v => `${v.title} ${v.content} ${(v.tags || []).join(' ')} ${v.category || ''}`);
      const matches = ranked.filter(r => r.score > 0).slice(0, limit).map(r => r.item);
      if (matches.length > 0) {
        return { data: { items: matches, total_in_vault: all.length, matched_by: 'relevance' as const } };
      }
      // Nothing matched the words used: return nothing rather than guess.
      return { data: { items: [], total_in_vault: all.length, matched_by: 'relevance' as const } };
    }
    return { data: { items: all.slice(0, limit), total_in_vault: all.length, matched_by: 'recency' as const } };
  }
};

const updateVaultMemory: ToolDefinition = {
  name: 'update_vault_memory',
  description: 'Change the content, title, category or tags of one of the student\'s Vault notes.',
  kind: 'write',
  inputSchema: z.object({
    id: idField,
    content: z.string().trim().min(1).max(4000).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    category: z.enum(CATEGORIES).optional(),
    tags: z.array(z.string().max(40)).max(12).optional()
  }).refine(v => v.content !== undefined || v.title !== undefined || v.category !== undefined || v.tags !== undefined, {
    message: 'at least one field to change is required'
  }),
  outputSchema: z.object({ item: VaultRecord }),
  handler(input, ctx) {
    const current = ownedItem(ctx.userId, input.id);
    const updates: Partial<MemoryVaultItem> = {};
    if (input.content !== undefined) updates.content = input.content.trim();
    if (input.title !== undefined) updates.title = input.title.trim();
    if (input.category !== undefined) updates.category = input.category;
    if (input.tags !== undefined) updates.tags = input.tags;

    const updated = dbService.updateMemoryVaultItem(ctx.userId, current.id, updates);
    if (!updated) throw new ToolError('internal_error', 'The Vault note could not be updated');
    return { data: { item: updated }, recordId: updated.id, recordKind: 'vault' };
  }
};

const deleteVaultMemory: ToolDefinition = {
  name: 'delete_vault_memory',
  description: 'Permanently delete one of the student\'s Vault notes.',
  kind: 'write',
  inputSchema: z.object({ id: idField }),
  outputSchema: z.object({ deleted: z.boolean(), item: VaultRecord }),
  handler(input, ctx) {
    const item = ownedItem(ctx.userId, input.id);
    const deleted = dbService.deleteMemoryVaultItem(ctx.userId, item.id);
    if (!deleted || dbService.getMemoryVaultItems(ctx.userId).some(v => v.id === item.id)) {
      throw new ToolError('internal_error', 'The Vault note could not be deleted');
    }
    return { data: { deleted: true, item }, recordId: item.id, recordKind: 'vault' };
  }
};

export const vaultTools: ToolDefinition[] = [saveVaultMemory, searchVaultMemory, updateVaultMemory, deleteVaultMemory];
