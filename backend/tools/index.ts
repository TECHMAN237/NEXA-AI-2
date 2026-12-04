import { ToolRegistry } from './ToolRegistry.js';
import { reminderTools } from './reminderTools.js';
import { eventTools } from './eventTools.js';
import { planningTools } from './planningTools.js';
import { studyTools } from './studyTools.js';
import { vaultTools } from './vaultTools.js';
import { contextTools } from './contextTools.js';

/** Builds a registry holding every application tool the AI layer may request. */
export function createToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of [
    ...reminderTools,
    ...eventTools,
    ...planningTools,
    ...studyTools,
    ...vaultTools,
    ...contextTools
  ]) {
    registry.register(tool);
  }
  return registry;
}

export { ToolRegistry } from './ToolRegistry.js';
export type { ToolContext, ToolDefinition } from './ToolRegistry.js';
