import { z } from 'zod';
import { agentRegistry } from './AgentRegistry.js';
import { AgentName, AgentResult, INTENT_NAMES, IntentName, MUTATING_INTENTS } from './types.js';

/**
 * Agent contracts.
 *
 * Agents are coordinated specialists, not independent chatbots. Each one receives a
 * controlled context package (see `AgentInput`: the request, the authorised operation with
 * its validated entities, the turn context, and a tool handle limited to its allow-list)
 * and must hand back an `AgentResult`. The orchestrator does not take that result on trust:
 * it is checked here against the output contract and against a few invariants that no
 * agent may break.
 */

const ToolResultSchema = z.object({
  ok: z.boolean(),
  tool: z.string(),
  data: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
  duplicate: z.boolean().optional(),
  recordId: z.string().optional(),
  recordKind: z.enum(['reminder', 'event', 'plan', 'vault']).optional()
});

export const AgentResultSchema = z.object({
  agent: z.string(),
  intent: z.enum(INTENT_NAMES),
  outcome: z.enum(['completed', 'needs_clarification', 'offered', 'not_found', 'failed', 'answered']),
  toolResults: z.array(ToolResultSchema),
  summary: z.string().min(1),
  question: z.string().optional(),
  pending: z.looseObject({ kind: z.string(), intent: z.string(), question: z.string() }).nullable().optional(),
  legacy: z.unknown().optional(),
  facts: z.record(z.string(), z.unknown()).optional(),
  synthesize: z.boolean().optional()
});

export interface ContractViolation {
  rule: string;
  detail: string;
}

/**
 * Validates an agent's output. Returns the violations found (empty = accepted).
 *
 * Invariants:
 *  1. shape     — the result matches the output schema;
 *  2. identity  — it comes from the agent that was asked, for the operation that was asked;
 *  3. tools     — every tool it reports having called is on that agent's allow-list;
 *  4. evidence  — "completed" on a record-changing operation requires a successful tool
 *                 result (an agent cannot declare success by itself);
 *  5. questions — "needs_clarification" must carry the question and the pending request.
 */
export function validateAgentResult(result: unknown, expectedAgent: AgentName, expectedIntent: IntentName): ContractViolation[] {
  const violations: ContractViolation[] = [];
  const parsed = AgentResultSchema.safeParse(result);
  if (!parsed.success) {
    return [{
      rule: 'shape',
      detail: parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || 'result'}: ${issue.message}`).join('; ')
    }];
  }
  const value = result as AgentResult;

  if (value.agent !== expectedAgent) violations.push({ rule: 'identity', detail: `result from "${value.agent}", expected "${expectedAgent}"` });
  if (value.intent !== expectedIntent) violations.push({ rule: 'identity', detail: `result for "${value.intent}", expected "${expectedIntent}"` });

  for (const toolResult of value.toolResults) {
    if (!agentRegistry.canUseTool(expectedAgent, toolResult.tool)) {
      violations.push({ rule: 'tools', detail: `${expectedAgent} reported a call to ${toolResult.tool}, which it may not use` });
    }
  }

  if (value.outcome === 'completed' && MUTATING_INTENTS.has(value.intent) && !value.toolResults.some(t => t.ok)) {
    violations.push({ rule: 'evidence', detail: 'reported "completed" without a successful tool result' });
  }

  if (value.outcome === 'needs_clarification' && (!value.question || !value.pending)) {
    violations.push({ rule: 'questions', detail: 'asked for clarification without a question or a pending request' });
  }

  return violations;
}
