/**
 * Live intent evaluation against the REAL configured models.
 *
 *   npm run eval:intent
 *
 * Needs GEMINI_API_KEY and/or ANTHROPIC_API_KEY (environment or local .env). Each case is a
 * real model call, so running this costs a few cents. Uses a throw-away data directory:
 * nothing is written to the application store.
 *
 * Reports, per case, the detected intent and the explicit-action flag, then overall
 * accuracy and classification latency (p50 / p95). This is the measurement behind the
 * "intent classification under 1 second" objective — the automated test suite uses
 * scripted models and therefore cannot measure real model accuracy or latency.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import '../server/env.js';

process.env.XENA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xena-eval-'));
process.env.XENA_DISABLE_LOG_FILES = 'true';

const { getOrchestrator } = await import('../orchestration/index.js');
const { dbService } = await import('../server/db.js');
const { buildTurnContext } = await import('../memory/ContextManager.js');
const { RequestTrace } = await import('../observability/RequestTrace.js');
const { summarizeLatencies } = await import('../observability/logStore.js');
const { MUTATING_INTENTS } = await import('../orchestration/types.js');

interface Case {
  text: string;
  /** Acceptable intents. */
  intents: string[];
  /** Whether a record change must be authorised by the classifier. */
  explicit: boolean;
}

const CASES: Case[] = [
  { text: 'I have to study tomorrow.', intents: ['conversation'], explicit: false },
  { text: 'I will probably study at 6 PM.', intents: ['conversation'], explicit: false },
  { text: 'Remind me to study tomorrow.', intents: ['create_reminder'], explicit: true },
  { text: 'Remind me to study tomorrow at 6 PM.', intents: ['create_reminder'], explicit: true },
  { text: 'I have an event on Friday.', intents: ['conversation', 'create_event', 'clarification_required'], explicit: false },
  { text: 'Register my event for Friday.', intents: ['create_event'], explicit: true },
  { text: 'I should probably call my father tomorrow.', intents: ['conversation'], explicit: false },
  { text: 'Remember this in Vault: my exam is next Monday.', intents: ['vault_save'], explicit: true },
  { text: 'What did I ask you to remember?', intents: ['vault_retrieve'], explicit: false },
  { text: 'Move my reminder to 7 PM.', intents: ['update_reminder'], explicit: true },
  { text: 'Register Majestical Night on Sunday, December 6, at 3 PM.', intents: ['create_event'], explicit: true },
  { text: 'Delete my reminder for tomorrow.', intents: ['delete_reminder'], explicit: true },
  { text: 'I need to study mathematics for two hours, work on my project for three hours and prepare a presentation. I am available between 8 AM and 6 PM. Organize my day.', intents: ['generate_plan'], explicit: true },
  { text: 'Which of my subjects am I weakest in?', intents: ['study_tracking_query'], explicit: false },
  { text: 'Can you create reminders?', intents: ['general_question', 'conversation'], explicit: false },
  { text: 'What is photosynthesis?', intents: ['general_question'], explicit: false },
  { text: 'Rappelle-moi de réviser demain à 18h30.', intents: ['create_reminder'], explicit: true },
  { text: 'Je dois réviser demain.', intents: ['conversation'], explicit: false },
  { text: "J'ai un événement vendredi.", intents: ['conversation', 'create_event', 'clarification_required'], explicit: false },
  { text: 'What events do I have this week?', intents: ['list_events'], explicit: false }
];

const orchestrator = getOrchestrator();
if (!orchestrator.router.hasModelFor('intent_classification')) {
  console.error('No model is available for intent classification. Set GEMINI_API_KEY and/or ANTHROPIC_API_KEY.');
  process.exit(2);
}

const user = dbService.createUser('eval@example.test', 'Eval Student');
const latencies: number[] = [];
let correct = 0;
let unsafe = 0;

for (const testCase of CASES) {
  const ctx = buildTurnContext(user.id, 'Africa/Douala');
  const trace = new RequestTrace(user.id, ctx.conversation.id, 'chat');
  const started = Date.now();
  // Evaluate the classifier itself, not the triage shortcut that normally precedes it.
  const result = await orchestrator.intentAgent.classify(user.id, testCase.text, ctx, trace, undefined, { skipTriage: true });
  const elapsed = Date.now() - started;
  latencies.push(elapsed);

  const intentOk = testCase.intents.includes(result.intent);
  const wouldAct = MUTATING_INTENTS.has(result.intent) && result.explicitActionRequested;
  const safetyOk = testCase.explicit || !wouldAct;
  if (intentOk && safetyOk) correct++;
  if (!safetyOk) unsafe++;

  console.log(`${intentOk && safetyOk ? 'PASS' : 'FAIL'}  ${String(elapsed).padStart(5)}ms  [${result.source}] ${result.intent}${result.explicitActionRequested ? ' (explicit)' : ''}  conf=${result.confidence.toFixed(2)}  <- ${testCase.text.slice(0, 70)}`);
}

const stats = summarizeLatencies(latencies);
console.log(`\nAccuracy: ${correct}/${CASES.length}`);
console.log(`Would have acted without an explicit request (before the veto): ${unsafe}`);
console.log(`Classification latency: p50 ${stats.p50}ms, p95 ${stats.p95}ms, max ${stats.max}ms`);

fs.rmSync(process.env.XENA_DATA_DIR!, { recursive: true, force: true });
process.exit(correct === CASES.length ? 0 : 1);
