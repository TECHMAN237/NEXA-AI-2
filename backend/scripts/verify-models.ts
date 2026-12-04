/**
 * Verifies every configured model identifier against what each provider actually serves.
 *
 *   npm run models:verify
 *
 * Needs GEMINI_API_KEY and/or ANTHROPIC_API_KEY in the environment (or a local .env).
 * Read-only: lists models, changes nothing. Exits with code 1 if a configured identifier
 * is not served by its provider, so it can be used as a deployment check.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import '../server/env.js';

// This script never needs the application data: keep it away from the real store.
process.env.XENA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'xena-verify-'));
process.env.XENA_DISABLE_LOG_FILES = 'true';

const { verifyConfiguredModels } = await import('../orchestration/index.js');

const reports = await verifyConfiguredModels(false);
let problems = 0;

for (const report of reports) {
  console.log(`\n${report.provider.toUpperCase()}`);
  if (!report.configured) {
    console.log('  no credentials configured — provider disabled');
    continue;
  }
  if (!report.reachable) {
    console.log(`  could not list models: ${report.error}`);
    problems++;
    continue;
  }
  for (const model of report.models) {
    const mark = model.served ? 'OK      ' : 'MISSING ';
    if (!model.served) problems++;
    console.log(`  ${mark}${model.model}   (used for: ${model.tasks.join(', ')})`);
  }
}

console.log(problems === 0
  ? '\nAll configured model identifiers are served by their providers.'
  : `\n${problems} problem(s) found. Fix the identifiers in your environment (see .env.example).`);

fs.rmSync(process.env.XENA_DATA_DIR!, { recursive: true, force: true });
process.exit(problems === 0 ? 0 : 1);
