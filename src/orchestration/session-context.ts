/**
 * Session Context Formatter
 *
 * Formats the parent session's conversation for the knowledge-search tool, which
 * exposes the recent history to the agent as context for store queries.
 */

import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { 
  buildSessionContext, 
  convertToLlm, 
  serializeConversation 
} from '@earendil-works/pi-coding-agent';

/**
 * Formats parent context for the initial coordinator.
 * Provides the full linear history of the current branch.
 */
export async function formatParentContext(ctx: ExtensionContext): Promise<string> {
  // Defensive: a synthesized/older host context may not provide sessionManager or
  // getBranch. Treat a missing branch as "no prior context" rather than throwing a
  // raw TypeError that would abort the coordinator.
  const branch =
    typeof ctx.sessionManager?.getBranch === 'function' ? ctx.sessionManager.getBranch() : [];
  const sessionContext = buildSessionContext(branch);
  const allMessages = sessionContext.messages;

  if (allMessages.length === 0) {
    return 'No previous context available.';
  }

  // Limit context to prevent overflow for the initial coordinator
  const MAX_CONTEXT_MESSAGES = 15;
  const recentMessages = allMessages.length > MAX_CONTEXT_MESSAGES 
    ? allMessages.slice(-MAX_CONTEXT_MESSAGES) 
    : allMessages;

  const llmMessages = convertToLlm(recentMessages);
  const serialized = serializeConversation(llmMessages);
    
  return [
    '## Parent Conversation History',
    'The following is the recent history of the conversation branch for your reference:',
    '',
    serialized
  ].join('\n');
}
