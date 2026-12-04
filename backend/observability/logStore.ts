import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DATA_DIR } from '../server/db.js';

/**
 * Append-only operational logs for the orchestration engine.
 *
 * Two streams, each one JSON object per line under <data dir>/logs:
 *   - agent_execution_logs.jsonl : one record per user turn (intent, agent, models, timings, outcome)
 *   - model_usage_logs.jsonl     : one record per model attempt (provider, model, latency, tokens, error class)
 *
 * They are deliberately kept out of db.json: that file is rewritten in full on every
 * change, and telemetry must never slow a user turn down. Records carry operational
 * metadata only — never message text, Vault content, record titles or credentials.
 */

export type LogStream = 'agent_execution_logs' | 'model_usage_logs';

const LOG_DIR = path.join(DATA_DIR, 'logs');
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const RING_SIZE = 300;

const rings: Record<LogStream, any[]> = {
  agent_execution_logs: [],
  model_usage_logs: []
};

let dirReady = false;
let diskWritesDisabled = false;

function ensureDir(): boolean {
  if (dirReady) return true;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    dirReady = true;
    return true;
  } catch {
    diskWritesDisabled = true;
    return false;
  }
}

function rotateIfNeeded(file: string): void {
  try {
    const stat = fs.statSync(file);
    if (stat.size >= MAX_FILE_BYTES) {
      fs.renameSync(file, `${file}.1`);
    }
  } catch { /* file does not exist yet */ }
}

export function appendLog(stream: LogStream, record: Record<string, unknown>): void {
  const ring = rings[stream];
  ring.push(record);
  if (ring.length > RING_SIZE) ring.shift();

  if (diskWritesDisabled || process.env.XENA_DISABLE_LOG_FILES === 'true') return;
  if (!ensureDir()) return;
  const file = path.join(LOG_DIR, `${stream}.jsonl`);
  rotateIfNeeded(file);
  fs.appendFile(file, JSON.stringify(record) + '\n', err => {
    if (err) diskWritesDisabled = true;
  });
}

export function recentLogs<T = any>(stream: LogStream, limit = 50): T[] {
  const ring = rings[stream];
  return ring.slice(Math.max(0, ring.length - limit)).reverse() as T[];
}

export function clearLogBuffers(): void {
  rings.agent_execution_logs.length = 0;
  rings.model_usage_logs.length = 0;
}

/**
 * Privacy-safe user reference for logs: a salted, truncated hash. Stable per deployment so
 * one student's requests can be correlated, without the raw user id appearing in telemetry.
 */
export function hashUserId(userId: string): string {
  const salt = process.env.XENA_LOG_SALT || 'xena-ai';
  return 'u_' + crypto.createHash('sha256').update(`${salt}:${userId}`).digest('hex').slice(0, 12);
}

export function newRequestId(): string {
  return 'req_' + crypto.randomBytes(9).toString('base64url');
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export interface LatencySummary {
  count: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function summarizeLatencies(values: number[]): LatencySummary {
  const sorted = values.filter(v => Number.isFinite(v)).sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1] : 0
  };
}
