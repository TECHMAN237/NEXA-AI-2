import '../../tests/setup.js';
import type { Scenario } from '../dsl.js';
import { CONVERSATION_SCENARIOS } from './conversation.js';
import { UNDERSTANDING_SCENARIOS } from './understanding.js';
import { MODULE_SCENARIOS } from './modules.js';
import { ROBUSTNESS_SCENARIOS } from './robustness.js';

/**
 * The versioned evaluation dataset: every scenario, in a fixed order. Scenario ids are
 * assigned in this order, so add new scenarios at the end of a category's list and bump
 * DATASET_VERSION in dsl.ts when the set changes.
 */
export const ALL_SCENARIOS: Scenario[] = [
  ...CONVERSATION_SCENARIOS,
  ...UNDERSTANDING_SCENARIOS,
  ...MODULE_SCENARIOS,
  ...ROBUSTNESS_SCENARIOS
];
