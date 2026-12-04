import { z } from 'zod';
import { dbService } from '../server/db.js';
import { getAIConfig } from '../providers/modelConfig.js';
import { conversationStateStore } from '../memory/ConversationStateStore.js';
import { summaryStore } from '../memory/ConversationSummary.js';
import { ToolDefinition, ToolError } from './ToolRegistry.js';
import { clip } from './shared.js';

/** Conversation-memory tools (Memory Agent only). Always scoped to the caller's own conversation. */

const getConversationContext: ToolDefinition = {
  name: 'get_conversation_context',
  description: 'Read the rolling summary, the most recent messages and any pending question for the current conversation.',
  kind: 'read',
  inputSchema: z.object({ recent_messages: z.number().int().min(0).max(40).optional() }),
  outputSchema: z.object({
    summary: z.string().nullable(),
    summarized_message_count: z.number(),
    total_messages: z.number(),
    recent: z.array(z.object({ sender: z.string(), text: z.string() })),
    pending_question: z.string().nullable()
  }),
  handler(input, ctx) {
    // getMessagesForUser returns nothing for a conversation the caller does not own.
    const messages = dbService.getMessagesForUser(ctx.userId, ctx.conversationId);
    const record = summaryStore.get(ctx.userId, ctx.conversationId);
    const state = conversationStateStore.get(ctx.userId, ctx.conversationId);
    const count = input.recent_messages ?? getAIConfig().memory.shortTermMessages;
    return {
      data: {
        summary: record?.summary || null,
        summarized_message_count: record?.covered_message_count || 0,
        total_messages: messages.length,
        recent: messages.slice(-count).map(m => ({ sender: m.sender, text: clip(m.text, 500) })),
        pending_question: state.pending?.question || null
      }
    };
  }
};

const updateConversationSummary: ToolDefinition = {
  name: 'update_conversation_summary',
  description: 'Replace the rolling summary of the current conversation.',
  kind: 'write',
  inputSchema: z.object({
    summary: z.string().trim().min(1).max(12000),
    covered_message_count: z.number().int().min(0).optional()
  }),
  outputSchema: z.object({ saved: z.boolean(), covered_message_count: z.number() }),
  handler(input, ctx) {
    const owns = dbService.getConversations(ctx.userId).some(c => c.id === ctx.conversationId);
    if (!owns) throw new ToolError('not_found', 'Conversation not found');
    const total = dbService.getMessagesForUser(ctx.userId, ctx.conversationId).length;
    const covered = Math.min(total, input.covered_message_count ?? Math.max(0, total - getAIConfig().memory.shortTermMessages));
    summaryStore.save({
      conversation_id: ctx.conversationId,
      user_id: ctx.userId,
      summary: input.summary.trim().slice(0, getAIConfig().memory.summaryMaxChars),
      covered_message_count: covered,
      source: 'model',
      updated_at: new Date().toISOString()
    });
    return { data: { saved: true, covered_message_count: covered } };
  }
};

export const contextTools: ToolDefinition[] = [getConversationContext, updateConversationSummary];
