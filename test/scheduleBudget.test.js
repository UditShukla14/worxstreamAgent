import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { jitterSecondsFor } from '../src/nova/schedules/cronSchedule.js';
import { computeScheduledNextRunAt, computeFlowNextRunAt } from '../src/nova/schedules/flowEngine.js';
import { validateRunSettings, maxAllowedRunCostUsd } from '../src/nova/schedules/scheduleSettings.js';
import { resolveRunCostCapUsd } from '../src/nova/schedules/novaEngine.js';

const NY = 'America/New_York';
const from = new Date('2026-12-04T20:00:00Z');

describe('schedule jitter', () => {
  it('is stable per schedule and within the window', () => {
    const a = jitterSecondsFor('6ad26d7cb7c1091444b858ae', 900);
    assert.equal(a, jitterSecondsFor('6ad26d7cb7c1091444b858ae', 900));
    assert.ok(a >= 0 && a < 900);
  });
  it('spreads different schedules out', () => {
    const ids = Array.from({ length: 200 }, (_, i) => `6ad26d7cb7c1091444b8${String(i).padStart(4, '0')}`);
    const offsets = new Set(ids.map((id) => jitterSecondsFor(id, 900)));
    assert.ok(offsets.size > 100, `only ${offsets.size} distinct offsets for 200 ids`);
  });
  it('is zero when disabled or there is no id', () => {
    assert.equal(jitterSecondsFor('abc', 0), 0);
    assert.equal(jitterSecondsFor(undefined, 900), 0);
  });
});

describe('computeScheduledNextRunAt', () => {
  const cron = { _id: '6ad26d7cb7c1091444b858ae', cadence_type: 'cron', cron_expression: '0 9 * * 1-5', timezone: NY };
  it('adds the schedule\'s offset to the cadence slot, never more than the max', () => {
    const base = computeFlowNextRunAt(cron, from);
    const next = computeScheduledNextRunAt(cron, from, 900);
    const delta = (next - base) / 1000;
    assert.equal(delta, jitterSecondsFor(cron._id, 900));
    assert.ok(delta >= 0 && delta < 900);
  });
  it('is exact when jitter is 0', () => {
    assert.equal(computeScheduledNextRunAt(cron, from, 0).toISOString(), computeFlowNextRunAt(cron, from).toISOString());
  });
  it('never delays one-time or manual schedules', () => {
    const once = { _id: 'x1', cadence_type: 'once', fire_at: new Date('2026-12-10T15:00:00Z') };
    assert.equal(computeScheduledNextRunAt(once, from, 900).toISOString(), '2026-12-10T15:00:00.000Z');
    assert.equal(computeScheduledNextRunAt({ _id: 'x2', cadence_type: 'manual' }, from, 900), null);
  });
  it('applies to the older cadences too (daily at local time)', () => {
    const daily = { _id: '6ad26d7cb7c1091444b858af', cadence_type: 'interval', interval_days: 1, run_at_local_time: '19:00', timezone: NY };
    const delta = (computeScheduledNextRunAt(daily, from, 900) - computeFlowNextRunAt(daily, from)) / 1000;
    assert.equal(delta, jitterSecondsFor(daily._id, 900));
  });
});

describe('per-schedule run settings', () => {
  it('accepts catalog models and clearing values', () => {
    assert.equal(validateRunSettings({ model: 'claude-haiku-4-5' }), null);
    assert.equal(validateRunSettings({ model: '' }), null);
    assert.equal(validateRunSettings({}), null);
    assert.equal(validateRunSettings({ max_run_cost_usd: 0 }), null);
  });
  it('rejects unknown models and out-of-range caps', () => {
    assert.match(validateRunSettings({ model: 'claude-haiku-9' }), /Unknown model/);
    assert.match(validateRunSettings({ max_run_cost_usd: 0.01 }), /at least/);
    assert.match(validateRunSettings({ max_run_cost_usd: 1000 }, { markupRate: 0.2 }), /platform limit/);
    assert.equal(validateRunSettings({ max_run_cost_usd: 2.5 }, { markupRate: 0.2 }), null);
  });
  it('platform limit is shown in charged dollars (cost + markup)', () => {
    assert.equal(maxAllowedRunCostUsd(0.2, 8), 9.6);
  });
  it('the effective cap is the lower of the platform limit and the schedule cap (converted to provider cost)', () => {
    assert.equal(resolveRunCostCapUsd({}, 0.2, 8), 8);
    assert.equal(resolveRunCostCapUsd({ max_run_cost_usd: 6 }, 0.2, 8), 5); // $6 charged = $5 provider cost
    assert.equal(resolveRunCostCapUsd({ max_run_cost_usd: 50 }, 0.2, 8), 8);
    assert.equal(resolveRunCostCapUsd({ max_run_cost_usd: null }, 0.2, 8), 8);
  });
});
