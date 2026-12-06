import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyScheduledOutcome, isRetryable, scheduleError } from '../src/nova/schedules/scheduleOutcome.js';

const cfg = { maxRetries: 2, retryBackoffMinutes: [10, 45], pauseAfterFailures: 3, pauseAfterFailuresHourly: 6 };
const NOW = new Date('2026-12-03T14:00:00Z');
const NEXT_DAY = new Date('2026-12-04T14:00:00Z');
const computeNext = () => NEXT_DAY;
const def = (extra = {}) => ({ cadence_type: 'interval', active: true, retry_count: 0, consecutive_failures: 0, ...extra });
const run = (d, error, ok = false) => applyScheduledOutcome(d, { ok, error, now: NOW, computeNext, cfg });

describe('scheduled run outcome', () => {
  it('success moves to the next slot and clears failure state', () => {
    const d = def({ retry_count: 1, consecutive_failures: 2, last_error: 'x' });
    assert.equal(run(d, null, true).outcome, 'ok');
    assert.equal(d.next_run_at, NEXT_DAY);
    assert.equal(d.consecutive_failures, 0);
    assert.equal(d.retry_count, 0);
  });

  it('transient failure retries with backoff, never hourly forever', () => {
    const d = def();
    assert.equal(run(d, new Error('503 overloaded')).outcome, 'retry');
    assert.equal(d.next_run_at.toISOString(), '2026-12-03T14:10:00.000Z');
    assert.equal(run(d, new Error('503 overloaded')).outcome, 'retry');
    assert.equal(d.next_run_at.toISOString(), '2026-12-03T14:45:00.000Z');
    const last = run(d, new Error('503 overloaded'));
    assert.equal(last.outcome, 'failed');
    assert.equal(d.next_run_at, NEXT_DAY);
    assert.equal(d.consecutive_failures, 1);
    assert.equal(d.retry_count, 0);
  });

  it('budget / partial-delivery / access errors are not retried', () => {
    for (const code of ['budget_exceeded', 'partial_delivery', 'not_deliverable']) {
      const d = def();
      assert.equal(run(d, scheduleError('boom', code)).outcome, 'failed');
      assert.equal(d.next_run_at, NEXT_DAY);
    }
    assert.equal(isRetryable(new Error('User does not have access to this company')), false);
  });

  it('pauses after repeated failed periods', () => {
    const d = def({ consecutive_failures: 2 });
    const r = run(d, scheduleError('x', 'budget_exceeded'));
    assert.equal(r.pausedNow, true);
    assert.equal(d.active, false);
    assert.match(d.paused_reason, /Paused automatically/);
  });

  it('hourly schedules never retry early and tolerate more failures', () => {
    const d = def({ cadence_type: 'hourly', consecutive_failures: 4 });
    assert.equal(run(d, new Error('503')).outcome, 'failed');
    assert.equal(d.active, true);
    assert.equal(d.next_run_at, NEXT_DAY);
    assert.equal(run(d, new Error('503')).outcome, 'paused');
  });

  it('a retry that would land after the next slot is skipped', () => {
    const d = def();
    applyScheduledOutcome(d, { ok: false, error: new Error('503'), now: NOW, computeNext: () => new Date('2026-12-03T14:05:00Z'), cfg });
    assert.equal(d.next_run_at.toISOString(), '2026-12-03T14:05:00.000Z');
    assert.equal(d.consecutive_failures, 1);
  });

  it('needs_input is neutral: next slot, counters untouched', () => {
    const d = def({ consecutive_failures: 2, retry_count: 1 });
    const r = applyScheduledOutcome(d, { ok: true, neutral: true, now: NOW, computeNext, cfg });
    assert.equal(r.outcome, 'neutral');
    assert.equal(d.next_run_at, NEXT_DAY);
    assert.equal(d.consecutive_failures, 2);
    assert.equal(d.retry_count, 0);
    assert.equal(d.active, true);
  });
});
