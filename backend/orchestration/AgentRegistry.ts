import type { ModelTask } from '../providers/modelConfig.js';
import type { AgentName } from './types.js';

/**
 * Agent Registry — the single declaration of what each logical agent is for, which model
 * task(s) it may request from the router, and which tools it is permitted to call.
 *
 * Agents never call each other and never touch storage directly. The Central Orchestrator
 * selects an agent, the agent requests tools through the Tool Registry, and the registry
 * checks the permission list below before anything runs.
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
}

const DEFINITIONS: AgentDefinition[] = [
  {
    name: 'intent',
    title: 'Intent Detection Agent',
    responsibility: 'Classifies what the student wants, extracts entities and decides whether an action was explicitly requested.',
    modelTasks: ['intent_classification', 'ambiguity_resolution'],
    tools: [],
    canMutate: false
  },
  {
    name: 'conversation',
    title: 'Conversation Agent',
    responsibility: 'Natural, context-aware conversation. Never creates or changes records; may offer to.',
    modelTasks: ['simple_conversation', 'conversation', 'complex_reasoning'],
    tools: [],
    canMutate: false
  },
  {
    name: 'reminder',
    title: 'Reminder Agent',
    responsibility: 'Creates, lists, updates and deletes reminders, including their notification offsets.',
    modelTasks: [],
    tools: ['create_reminder', 'get_reminder', 'list_reminders', 'update_reminder', 'delete_reminder', 'list_events'],
    canMutate: true
  },
  {
    name: 'event',
    title: 'Event Agent',
    responsibility: 'Creates, lists, updates and deletes events and their advance notifications. Events are never stored as reminders.',
    modelTasks: [],
    tools: ['create_event', 'get_event', 'list_events', 'update_event', 'delete_event'],
    canMutate: true
  },
  {
    name: 'planning',
    title: 'Planning Agent',
    responsibility: 'Turns tasks, durations, priorities and available time into a realistic saved schedule.',
    modelTasks: ['complex_planning'],
    tools: ['generate_study_plan', 'get_study_plan', 'update_study_plan', 'list_events', 'get_study_tracking_data', 'get_student_profile'],
    canMutate: true
  },
  {
    name: 'study_tracking',
    title: 'Study Tracking Agent',
    responsibility: 'Reads and analyses the student\'s recorded subjects, confidence levels and exam dates. Read-only.',
    modelTasks: [],
    tools: ['get_study_tracking_data', 'get_student_profile'],
    canMutate: false
  },
  {
    name: 'vault',
    title: 'Vault Agent',
    responsibility: 'Saves, searches, updates and deletes information the student explicitly asked Xena to keep.',
    modelTasks: [],
    tools: ['save_vault_memory', 'search_vault_memory', 'update_vault_memory', 'delete_vault_memory'],
    canMutate: true
  },
  {
    name: 'memory',
    title: 'Memory Agent',
    responsibility: 'Conversational continuity: short-term state, rolling summaries and learned long-term preferences.',
    modelTasks: ['summarization', 'memory_extraction'],
    tools: ['get_conversation_context', 'update_conversation_summary'],
    canMutate: false
  },
  {
    name: 'response',
    title: 'Response Generation Agent',
    responsibility: 'Phrases the final reply strictly from verified execution results.',
    modelTasks: ['response_generation'],
    tools: [],
    canMutate: false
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
