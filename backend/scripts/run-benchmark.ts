/**
 * Conversation benchmark.
 *
 *   npm run benchmark                 run every scenario and print the summary
 *   npm run benchmark -- --write      also write docs/benchmark-report.md
 *   npm run benchmark -- reminders    only one category (or a scenario id prefix)
 *   npm run benchmark -- --dump voice print every turn (used while writing scenarios)
 *   npm run benchmark -- --json       print the full report as JSON
 *
 * Needs no API key: the model providers are scripted. Uses a throw-away data directory,
 * so nothing is written to the application store. Exits with code 1 if a scenario fails.
 */
import '../tests/setup.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ALL_SCENARIOS } from '../benchmark/scenarios/index.js';
import { formatReport, runBenchmark } from '../benchmark/runner.js';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const only = args.filter(a => !a.startsWith('--'));

const report = await runBenchmark(ALL_SCENARIOS, { only, dump: flag('dump') });

if (flag('json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const t = report.totals;
  console.log(`\nXena conversation benchmark — dataset ${report.dataset_version}`);
  console.log(`${t.scenarios} scenarios in ${t.categories} categories, ${t.turns} turns, ${t.checks} checks`);
  console.log(`${t.passed} passed, ${t.failed} failed (${t.pass_rate}%) · ${t.negative_scenarios} negative scenarios`);
  console.log(`latency per turn (orchestration only): p50 ${report.latency.all.p50} ms, p95 ${report.latency.all.p95} ms, p99 ${report.latency.all.p99} ms`);
  for (const c of report.categories) {
    console.log(`  ${c.passed === c.scenarios ? 'ok  ' : 'FAIL'} ${c.label.padEnd(28)} ${c.passed}/${c.scenarios}`);
  }
  if (report.failures.length > 0) {
    console.log('\nFailed expectations:');
    for (const f of report.failures) {
      console.log(`  ${f.scenario} (${f.name}) turn ${f.turn || '-'}: ${f.check}\n      said:     ${f.said}\n      expected: ${f.expected}\n      actual:   ${f.actual}\n      class:    ${f.class}`);
    }
  }
}

if (flag('write')) {
  if (only.length > 0) {
    console.error('\n--write is ignored for a partial run: the report must cover the whole dataset.');
  } else {
    const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/benchmark-report.md');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, formatReport(report) + '\n', 'utf8');
    console.log(`\nReport written to ${target}`);
  }
}

process.exit(report.totals.failed > 0 ? 1 : 0);
