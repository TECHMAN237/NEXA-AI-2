import './setup.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { CATEGORIES } from '../benchmark/dsl.js';
import { ALL_SCENARIOS } from '../benchmark/scenarios/index.js';
import { runBenchmark } from '../benchmark/runner.js';

/**
 * The conversation benchmark as a regression gate: whole conversations, run against the
 * real orchestrator with scripted model providers. `npm run benchmark` runs the same
 * dataset and prints the per-category report.
 */
describe('conversation benchmark', () => {
  test('the dataset covers every required category, with negative tests in it', () => {
    assert.ok(ALL_SCENARIOS.length >= 150, `only ${ALL_SCENARIOS.length} scenarios`);
    assert.equal(new Set(ALL_SCENARIOS.map(s => s.id)).size, ALL_SCENARIOS.length, 'scenario ids are unique');
    assert.equal(CATEGORIES.length, 20);
    for (const [key, label] of CATEGORIES) {
      const count = ALL_SCENARIOS.filter(s => s.category === key).length;
      assert.ok(count >= 6, `${label}: only ${count} scenarios`);
    }
    const negatives = ALL_SCENARIOS.filter(s => s.negative).length;
    assert.ok(negatives >= 40, `only ${negatives} negative scenarios`);
    // Conversations, not isolated messages: a good share of scenarios span several turns.
    const multiTurn = ALL_SCENARIOS.filter(s => s.turns.length >= 2).length;
    assert.ok(multiTurn >= ALL_SCENARIOS.length / 2, `only ${multiTurn} multi-turn scenarios`);
  });

  test('every scenario passes', async () => {
    const report = await runBenchmark(ALL_SCENARIOS);
    const details = report.failures
      .map(f => `\n  ${f.scenario} (${f.name}) turn ${f.turn || '-'}: ${f.check}\n    said: ${f.said}\n    expected: ${f.expected}\n    actual: ${f.actual}\n    class: ${f.class}`)
      .join('');
    assert.equal(report.totals.failed, 0, `${report.totals.failed} of ${report.totals.scenarios} scenarios failed:${details}`);
    assert.equal(report.totals.categories, 20);
  });
});
