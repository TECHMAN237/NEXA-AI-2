import { getAIConfig } from '../providers/modelConfig.js';
import type { Message } from '../types/index.js';

/**
 * Short-term window selection (Layer A — immediate context).
 *
 * The window is bounded twice: by a message count and by an estimated token budget, so a
 * few very long messages cannot crowd the context any more than many short ones can.
 * Whatever falls outside the window is the rolling summary's responsibility.
 */

/** Rough token estimate: ~4 characters per token for English and French prose. */
export function estimateTokens(text: string): number {
  return Math.ceil((text || '').length / 4);
}

const MIN_WINDOW_MESSAGES = 4;

/** Number of trailing messages that form the short-term window for this transcript. */
export function windowCount(messages: Message[]): number {
  const config = getAIConfig().memory;
  let count = Math.min(config.shortTermMessages, messages.length);
  let tokens = 0;
  for (let i = messages.length - count; i < messages.length; i++) tokens += estimateTokens(messages[i].text);
  while (count > MIN_WINDOW_MESSAGES && tokens > config.windowTokenBudget) {
    tokens -= estimateTokens(messages[messages.length - count].text);
    count--;
  }
  return count;
}

export function selectWindow(messages: Message[]): Message[] {
  const count = windowCount(messages);
  return count > 0 ? messages.slice(-count) : [];
}
