/**
 * Test bootstrap. MUST be the first import of every test file: it points the data store at
 * a throw-away directory and removes provider credentials BEFORE any application module is
 * loaded, so tests can never touch real data or call a real model.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xena-test-'));
process.env.XENA_DATA_DIR = dataDir;
process.env.XENA_DISABLE_LOG_FILES = 'true';
process.env.GEMINI_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';
process.env.ANTHROPIC_AUTH_TOKEN = '';
process.env.XENA_DEFAULT_TIMEZONE = 'Africa/Douala';
delete process.env.XENA_ORCHESTRATOR;
delete process.env.XENA_RESPONSE_GENERATION;

process.on('exit', () => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

export const TEST_DATA_DIR = dataDir;
export const TEST_TIMEZONE = 'Africa/Douala';
