import type { ModelTask } from '../providers/modelConfig.js';
import type { AgentName } from './types.js';

/**
 * Agent Registry — the single declaration of what each logical agent is for, the contract
 * it works under, which model task(s) it may request from the router, and which tools it
 * is permitted to call.
 *
 * Agents never call each other and never touch storage directly. The Central Orchestrator
 * selects an agent, the agent requests tools through the Tool Registry, and the registry
 * checks the permission list below before anything runs. The orchestrator then validates
 * the agent's output against its contract (orchestration/AgentContracts.ts).
 */

export interface AgentDefinition {
  name: AgentName;
  title: string;
  responsibility: string;
  /** Model tasks this agent may route. Empty = fully deterministic agent. */
  modelTasks: ModelTask[];
  /** Tool allow-list. Anything not listed is denied. */
  tools: string[];
  /** True if the agent may create, change or delete student records. */
  canMutate: boolean;
  /** What the agent receives (its controlled context package). */
  input: string;
  /** What the agent must return. */
  output: string;
  /** Which model tier the agent prefers, and when. */
  modelPreference: string;
  /** Hard time limit for one invocation, in milliseconds. */
  timeoutMs: number;
  /** Execution constraints the agent must respect. */
  constraints: string[];
}

const ACTION_INPUT = 'AgentInput — the student\'s message, the authorised operation (intent + validated entities), the turn context (timezone, local time, conversation state), the pending request it continues (if any), and a tool handle restricted to its allow-list. No raw conversation history.';
const ACTION_OUTPUT = 'AgentResult — outcome, verified tool results, a deterministic summary built only from those results, an optional clarification question with the pending request, and structured facts.';
const NO_MODEL = 'None: deterministic.';

const DEFINITIONS: AgentDefinition[] = [
  {
    name: 'intent',
    title: 'Intent Detection Agent',
    responsibility: 'Classifies what the student wants, extracts entities and decides whether an action was explicitly requested.',
    modelTasks: ['intent_classification', 'ambiguity_resolution'],
    tools: [],
    canMutate: false,
    input: 'The current message, the last six messages, the conversation state (pending question, last record, open offer, topics, focus) and the rolling summary.',
    output: 'IntentResult — validated against IntentClassificationSchema; dates and times re-resolved deterministically.',
    modelPreference: 'Fast model. Escalates once to the advanced-reasoning model only when unsure about something that would change a record.',
    timeoutMs: 12000,
    constraints: ['Never executes anything.', 'Skipped entirely for plain conversation (triage).', 'Falls back to deterministic grammar when no model is reachable.']
  },
  {
    name: 'conversation',
    title: 'Conversation Agent',
    responsibility: 'Natural, context-aware conversation. Never creates or changes records; may offer to.',
    modelTasks: ['simple_conversation', 'conversation', 'complex_reasoning'],
    tools: [],
    canMutate: false,
    input: 'The message, the short-term window, the rolling summary, topic threads and focus, relevance-filtered student records, retrieved earlier statements, and an optional offer or resumed-topic note.',
    output: 'Reply text (streamed when the channel supports it).',
    modelPreference: 'By complexity level: 0 fast model, 1-2 default model, 3-4 advanced-reasoning model for questions that ask for reasoning.',
    timeoutMs: 30000,
    constraints: ['No tools.', 'A reply claiming a completed action is corrected by the truth guard.']
  },
  {
    name: 'reminder',
    title: 'Reminder Agent',
    responsibility: 'Creates, lists, updates and deletes reminders, including their notification offsets.',
    modelTasks: [],
    tools: ['create_reminder', 'get_reminder', 'list_reminders', 'update_reminder', 'delete_reminder', 'list_events'],
    canMutate: true,
    input: ACTION_INPUT,
    output: ACTION_OUTPUT,
    modelPreference: NO_MODEL,
    timeoutMs: 15000,
    constraints: ['Asks one question at a time for missing details.', 'Never guesses between several candidate reminders.', 'Confirms before deleting an inferred target.']
  },
  {
    name: 'event',
    title: 'Event Agent',
    responsibility: 'Creates, lists, updates and deletes events and their advance notifications. Events are never stored as reminders.',
    modelTasks: [],
    tools: ['create_event', 'get_event', 'list_events', 'update_event', 'delete_event'],
    canMutate: true,
    input: ACTION_INPUT,
    output: ACTION_OUTPUT,
    modelPreference: NO_MODEL,
    timeoutMs: 15000,
    constraints: ['Never creates a reminder record for an event.', 'Refuses placeholder names such as "my event".', 'Confirms before deleting an inferred target.']
  },
  {
    name: 'planning',
    title: 'Planning Agent',
    responsibility: 'Turns tasks, durations, priorities and available time into a realistic saved schedule, and edits or explains an existing one.',
    modelTasks: ['complex_planning'],
    tools: ['generate_study_plan', 'get_study_plan', 'update_study_plan', 'list_events', 'get_study_tracking_data', 'get_student_profile'],
    canMutate: true,
    input: `${ACTION_INPUT} Plus the request's complexity level.`,
    output: ACTION_OUTPUT,
    modelPreference: 'None for plans whose tasks the student listed. Advanced-reasoning model (level 3+, or tasks to be derived from study data) to PROPOSE the task breakdown; placement is always deterministic.',
    timeoutMs: 90000,
    constraints: ['A model proposal is validated and may not drop a task the student listed.', 'Times never overlap and existing events are respected.', 'Reminders for plan blocks only when asked.']
  },
  {
    name: 'study_tracking',
    title: 'Study Tracking Agent',
    responsibility: 'Reads and analyses the student\'s recorded subjects, confidence levels and exam dates. Read-only.',
    modelTasks: [],
    tools: ['get_study_tracking_data', 'get_student_profile'],
    canMutate: false,
    input: ACTION_INPUT,
    output: ACTION_OUTPUT,
    modelPreference: NO_MODEL,
    timeoutMs: 15000,
    constraints: ['Read-only.', 'An empty record is reported as empty; nothing is inferred or defaulted.']
  },
  {
    name: 'vault',
    title: 'Vault Agent',
    responsibility: 'Saves, searches, updates and deletes information the student explicitly asked Xena to keep.',
    modelTasks: [],
    tools: ['save_vault_memory', 'search_vault_memory', 'update_vault_memory', 'delete_vault_memory'],
    canMutate: true,
    input: ACTION_INPUT,
    output: ACTION_OUTPUT,
    modelPreference: NO_MODEL,
    timeoutMs: 15000,
    constraints: ['Only explicit saves.', 'Returns nothing rather than guess when a search matches nothing.', 'Confirms before deleting an inferred target.']
  },
  {
    name: 'memory',
    title: 'Memory Agent',
    responsibility: 'Conversational continuity: short-term state, rolling summaries and learned long-term preferences.',
    modelTasks: ['summarization', 'memory_extraction'],
    tools: ['get_conversation_context', 'update_conversation_summary'],
    canMutate: false,
    input: 'The completed turn (message and effective intent) and the conversation transcript outside the short-term window.',
    output: 'An updated rolling summary and, occasionally, one learned preference. Nothing is returned to the student.',
    modelPreference: 'Fast model, in the background after the reply has been sent.',
    timeoutMs: 30000,
    constraints: ['Never on the student\'s latency path.', 'Never writes to the Vault.', 'Summaries are never the source of truth for records.']
  },
  {
    name: 'response',
    title: 'Response Generation Agent',
    responsibility: 'Phrases the final reply strictly from verified execution results.',
    modelTasks: ['response_generation'],
    tools: [],
    canMutate: false,
    input: 'The validated AgentResults of the turn (outcome, facts, deterministic summary), the student\'s message and language.',
    output: 'Reply text.',
    modelPreference: 'None for simple single-step results in English or French (verified template). Fast model for synthesis, several results, or other languages.',
    timeoutMs: 12000,
    constraints: ['May only assert what a tool confirmed.', 'Falls back to the deterministic summary when a model is unavailable, over budget, or fails the truth check.']
  }
];

const BY_NAME = new Map<AgentName, AgentDefinition>(DEFINITIONS.map(d => [d.name, d]));

export const agentRegistry = {
  get(name: AgentName): AgentDefinition {
    const definition = BY_NAME.get(name);
    if (!definition) throw new Error(`Unknown agent: ${name}`);
    return definition;
  },

  list(): AgentDefinition[] {
    return DEFINITIONS.slice();
  },

  canUseTool(agent: AgentName, tool: string): boolean {
    return BY_NAME.get(agent)?.tools.includes(tool) ?? false;
  },

  canRouteTask(agent: AgentName, task: ModelTask): boolean {
    return BY_NAME.get(agent)?.modelTasks.includes(task) ?? false;
  }
};
