import crypto from 'crypto';
import { z } from 'zod';
import { dbService } from '../server/db.js';
import { agentRegistry } from '../orchestration/AgentRegistry.js';
import type { AgentName, RecordKind, ToolErrorCode, ToolResult } from '../orchestration/types.js';
import type { RequestTrace } from '../observability/RequestTrace.js';
import type { ZonedNow } from '../utils/timezone.js';

/**
 * Secure Tool Registry.
 *
 * The only doorway between the AI layer and the student's data. Models never receive SQL,
 * storage handles or admin credentials: an agent names a predefined tool and supplies
 * arguments, and this registry enforces, in order:
 *
 *   1. the tool exists
 *   2. the calling agent is allowed to use it            (permission by agent)
 *   3. the acting user exists                            (user authorization)
 *   4. the arguments match the tool's input schema       (input validation)
 *   5. the call is not a replay of one just executed     (idempotency, write tools)
 *   6. the handler runs — every handler scopes its reads and writes to ctx.userId
 *      and verifies ownership of any record id it is given
 *   7. the result matches the tool's output schema       (output validation)
 *   8. the call is logged (tool, agent, status, latency — never the arguments)
 *
 * Deciding to act and acting are separate: the orchestrator's authorization gate decides,
 * this registry executes.
 */

export interface ToolContext {
  userId: string;
  conversationId: string;
  requestId: string;
  agent: AgentName;
  timezone: string;
  now: ZonedNow;
  trace?: RequestTrace;
}

export interface ToolHandlerOutput<O> {
  data: O;
  duplicate?: boolean;
  recordId?: string;
  recordKind?: RecordKind;
}

export class ToolError extends Error {
  constructor(readonly code: ToolErrorCode, message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolDefinition<I = any, O = any> {
  name: string;
  description: string;
  kind: 'read' | 'write';
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  handler(input: I, ctx: ToolContext): ToolHandlerOutput<O> | Promise<ToolHandlerOutput<O>>;
}

const IDEMPOTENCY_TTL_MS = 60 * 1000;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  private recentWrites = new Map<string, { at: number; result: ToolResult }>();

  register(tool: ToolDefinition): void {
    if (this.tools.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
    this.tools.set(tool.name, tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /** Provider-neutral tool declarations (JSON Schema) for the tools an agent may use. */
  describe(agent?: AgentName): Array<{ name: string; description: string; kind: string; input_schema: unknown; output_schema: unknown }> {
    return [...this.tools.values()]
      .filter(tool => !agent || agentRegistry.canUseTool(agent, tool.name))
      .map(tool => ({
        name: tool.name,
        description: tool.description,
        kind: tool.kind,
        input_schema: z.toJSONSchema(tool.inputSchema),
        output_schema: z.toJSONSchema(tool.outputSchema)
      }));
  }

  private fail(tool: string, code: ToolErrorCode, message: string): ToolResult {
    return { ok: false, tool, error: { code, message } };
  }

  private pruneIdempotency(now: number): void {
    if (this.recentWrites.size < 200) return;
    for (const [key, entry] of this.recentWrites) {
      if (now - entry.at > IDEMPOTENCY_TTL_MS) this.recentWrites.delete(key);
    }
  }

  async execute<O = any>(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolResult<O>> {
    const startedAt = Date.now();
    const finish = (result: ToolResult, status?: 'ok' | 'error' | 'denied' | 'duplicate' | 'invalid_input'): ToolResult<O> => {
      ctx.trace?.recordToolCall({
        tool: name,
        agent: ctx.agent,
        status: status || (result.ok ? (result.duplicate ? 'duplicate' : 'ok') : 'error'),
        error_code: result.error?.code,
        latency_ms: Date.now() - startedAt,
        record_id: result.recordId
      });
      return result as ToolResult<O>;
    };

    const tool = this.tools.get(name);
    if (!tool) return finish(this.fail(name, 'not_found', `Unknown tool: ${name}`), 'error');

    if (!agentRegistry.canUseTool(ctx.agent, name)) {
      return finish(this.fail(name, 'permission_denied', `Agent "${ctx.agent}" is not permitted to call ${name}`), 'denied');
    }

    if (!ctx.userId || !dbService.getUserById(ctx.userId)) {
      return finish(this.fail(name, 'not_authorized', 'No authenticated user for this tool call'), 'denied');
    }

    const parsed = tool.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const detail = parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
      return finish(this.fail(name, 'invalid_input', detail), 'invalid_input');
    }

    let idempotencyKey: string | null = null;
    if (tool.kind === 'write') {
      const now = Date.now();
      this.pruneIdempotency(now);
      // Scoped to one user turn: the same write requested twice while handling a single
      // message (e.g. a model listing one operation twice) runs once. Retries of a whole
      // turn are caught earlier by the orchestrator's turn de-duplication, and repeats
      // across turns by each create tool's own duplicate-record check — so a legitimate
      // "create it again" after a delete is never short-circuited by a stale cache entry.
      idempotencyKey = crypto
        .createHash('sha256')
        .update(`${ctx.requestId}|${ctx.userId}|${ctx.conversationId}|${name}|${stableStringify(parsed.data)}`)
        .digest('hex');
      const previous = this.recentWrites.get(idempotencyKey);
      if (previous && now - previous.at <= IDEMPOTENCY_TTL_MS) {
        return finish({ ...previous.result, duplicate: true }, 'duplicate');
      }
    }

    try {
      // One tool call = one write to the store, however many collections it touches (the
      // record, its notification schedule, the activity log). A failed write throws here.
      const output = await dbService.batch(() => tool.handler(parsed.data, ctx));
      const checked = tool.outputSchema.safeParse(output.data);
      if (!checked.success) {
        console.error(`[TOOL_OUTPUT_SCHEMA] ${name} produced output outside its declared schema:`,
          checked.error.issues.slice(0, 3).map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
        if (tool.kind === 'read') {
          return finish(this.fail(name, 'internal_error', `${name} returned data in an unexpected shape`), 'error');
        }
      }
      const result: ToolResult = {
        ok: true,
        tool: name,
        data: output.data,
        duplicate: output.duplicate,
        recordId: output.recordId,
        recordKind: output.recordKind
      };
      if (idempotencyKey) this.recentWrites.set(idempotencyKey, { at: Date.now(), result });
      return finish(result);
    } catch (err) {
      if (err instanceof ToolError) {
        return finish(this.fail(name, err.code, err.message), err.code === 'invalid_input' ? 'invalid_input' : 'error');
      }
      console.error(`[TOOL_ERROR] ${name} failed:`, err);
      return finish(this.fail(name, 'internal_error', 'The operation could not be completed'), 'error');
    }
  }

  /** Test hook: forget recent writes so identical calls in separate test cases execute. */
  resetIdempotency(): void {
    this.recentWrites.clear();
  }
}
