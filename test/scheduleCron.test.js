import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeCron, describeOnce, legacyToCron, nextCronRun, previewCronRuns, validateCadenceInput, validateCron,
} from '../src/nova/schedules/cronSchedule.js';
import { computeFlowNextRunAt, describeScheduleCadence } from '../src/nova/schedules/flowEngine.js';
import { applyScheduledOutcome } from '../src/nova/schedules/scheduleOutcome.js';

const NY = 'America/New_York';

describe('cron validation', () => {
  it('accepts normal expressions', () => {
    assert.equal(validateCron('0 9 * * 1-5', NY), null);
    assert.equal(validateCron('*/15 * * * *', NY), null);
    assert.equal(validateCron('0 7 1 * *', NY), null);
  });
  it('rejects wrong field count, bad values, bad timezone', () => {
    assert.match(validateCron('0 9 * *', NY), /exactly 5 fields/);
    assert.match(validateCron('* * * * * *', NY), /exactly 5 fields/);
    assert.match(validateCron('61 * * * *', NY), /Invalid cron/);
    assert.match(validateCron('0 9 * * *', 'Mars/Base'), /Unknown timezone/);
    assert.match(validateCron('', NY), /empty/);
  });
  it('rejects schedules faster than 15 minutes', () => {
    assert.match(validateCron('* * * * *', NY), /more often than every 15 minutes/);
    assert.match(validateCron('*/5 * * * *', NY), /more often/);
    assert.match(validateCron('0,5 9 * * *', NY), /more often/);
  });
});

describe('cron next run (timezone + DST aware)', () => {
  it('weekdays 9am New York: winter is 14:00 UTC, summer 13:00 UTC', () => {
    assert.equal(nextCronRun('0 9 * * 1-5', NY, new Date('2026-12-04T20:00:00Z')).toISOString(), '2026-12-07T14:00:00.000Z'); // Fri -> Mon
    assert.equal(nextCronRun('0 9 * * 1-5', NY, new Date('2026-07-01T00:00:00Z')).toISOString(), '2026-07-01T13:00:00.000Z');
  });
  it('previews several runs', () => {
    const runs = previewCronRuns('0 9 * * 1-5', NY, new Date('2026-12-04T20:00:00Z'), 3);
    assert.deepEqual(runs.map((d) => d.toISOString()), ['2026-12-07T14:00:00.000Z', '2026-12-08T14:00:00.000Z', '2026-12-09T14:00:00.000Z']);
  });
  it('returns null for garbage instead of throwing', () => {
    assert.equal(nextCronRun('nope', NY), null);
  });
});

describe('computeFlowNextRunAt for new cadences', () => {
  const from = new Date('2026-12-04T20:00:00Z');
  it('cron', () => {
    const next = computeFlowNextRunAt({ cadence_type: 'cron', cron_expression: '30 8 * * 1', timezone: NY }, from);
    assert.equal(next.toISOString(), '2026-12-07T13:30:00.000Z');
  });
  it('once: future fire_at, then null once it has passed', () => {
    const def = { cadence_type: 'once', fire_at: new Date('2026-12-10T15:00:00Z') };
    assert.equal(computeFlowNextRunAt(def, from).toISOString(), '2026-12-10T15:00:00.000Z');
    assert.equal(computeFlowNextRunAt(def, new Date('2026-12-10T15:00:01Z')), null);
  });
  it('manual never fires on its own', () => {
    assert.equal(computeFlowNextRunAt({ cadence_type: 'manual' }, from), null);
  });
});

describe('cadence input validation', () => {
  const now = new Date('2026-12-05T00:00:00Z');
  it('fire_at needs an offset and must be in the future', () => {
    assert.match(validateCadenceInput({ fire_at: '2026-12-10T15:00:00' }, now), /timezone offset/);
    assert.match(validateCadenceInput({ fire_at: '2026-12-01T15:00:00Z' }, now), /in the future/);
    assert.equal(validateCadenceInput({ fire_at: '2026-12-10T15:00:00-05:00' }, now), null);
  });
  it('cron and fire_at together are refused; type needs its field', () => {
    assert.match(validateCadenceInput({ cron_expression: '0 9 * * *', fire_at: '2026-12-10T15:00:00Z' }, now), /not both/);
    assert.match(validateCadenceInput({ cadence_type: 'cron' }, now), /required/);
    assert.match(validateCadenceInput({ cadence_type: 'once' }, now), /required/);
    assert.equal(validateCadenceInput({ cadence_type: 'manual' }, now), null);
  });
});

describe('descriptions and legacy conversion', () => {
  it('describes common crons in plain language', () => {
    assert.equal(describeCron('0 9 * * 1-5', NY), `Weekdays at 9:00 AM ${NY}`);
    assert.equal(describeCron('30 8 * * 1', NY), `Every Monday at 8:30 AM ${NY}`);
    assert.equal(describeCron('0 19 * * *', NY), `Every day at 7:00 PM ${NY}`);
    assert.equal(describeCron('0 7 1 * *', NY), `Monthly on day 1 at 7:00 AM ${NY}`);
    assert.equal(describeCron('*/30 * * * *', NY), 'Every 30 minutes');
    assert.equal(describeCron('15 9-17 * * 1-5', NY), `Weekdays, hourly at :15 from 9:00 AM to 5:00 PM ${NY}`);
    assert.match(describeCron('0 9 1-7 * 1', NY), /^Cron "/);
  });
  it('describeScheduleCadence handles the new types', () => {
    assert.equal(describeScheduleCadence({ cadence_type: 'cron', cron_expression: '0 9 * * 1-5', timezone: NY }), `Weekdays at 9:00 AM ${NY}`);
    assert.match(describeScheduleCadence({ cadence_type: 'once', fire_at: new Date('2026-12-10T20:00:00Z'), timezone: NY }), /^Once on Dec 10, 2026, 3:00 PM/);
    assert.match(describeScheduleCadence({ cadence_type: 'manual' }), /Manual only/);
    assert.match(describeOnce(null), /Once/);
  });
  it('converts older cadences to cron', () => {
    assert.deepEqual(legacyToCron({ cadence_type: 'interval', interval_days: 1, run_at_local_time: '19:00', timezone: NY }), { cron: '0 19 * * *', timezone: NY });
    assert.deepEqual(legacyToCron({ cadence_type: 'interval', interval_days: 1, run_at_hour_utc: 13 }), { cron: '0 13 * * *', timezone: 'UTC' });
    assert.deepEqual(legacyToCron({ cadence_type: 'monthly', day_of_month: 5, run_at_hour_local: 8, timezone: NY }), { cron: '0 8 5 * *', timezone: NY });
    assert.deepEqual(legacyToCron({ cadence_type: 'hourly', run_window_start_utc: 14, run_window_end_utc: 22 }), { cron: '0 14-22 * * *', timezone: 'UTC' });
    assert.deepEqual(legacyToCron({ cadence_type: 'hourly', run_window_start_utc: 22, run_window_end_utc: 4 }), { cron: '0 22-23,0-4 * * *', timezone: 'UTC' });
    assert.equal(legacyToCron({ cadence_type: 'interval', interval_days: 3 }), null);
  });
  it('the converted cron fires at the same time as the old cadence', () => {
    const from = new Date('2026-12-04T20:00:00Z');
    const old = { cadence_type: 'interval', interval_days: 1, run_at_local_time: '19:00', timezone: NY };
    const { cron, timezone } = legacyToCron(old);
    assert.equal(nextCronRun(cron, timezone, from).toISOString(), computeFlowNextRunAt(old, from).toISOString());
  });
});

describe('outcome for one-time schedules', () => {
  const cfg = { maxRetries: 2, retryBackoffMinutes: [10, 45], pauseAfterFailures: 3, pauseAfterFailuresHourly: 6 };
  const now = new Date('2026-12-10T15:00:00Z');
  const computeNext = (d, from) => computeFlowNextRunAt(d, from);
  it('switches itself off after it runs', () => {
    const d = { cadence_type: 'once', fire_at: new Date('2026-12-10T15:00:00Z'), active: true };
    applyScheduledOutcome(d, { ok: true, now, computeNext, cfg });
    assert.equal(d.active, false);
    assert.equal(d.next_run_at, null);
  });
  it('a failed one-time run retries, then switches off with a reason', () => {
    const d = { cadence_type: 'once', fire_at: new Date('2026-12-10T15:00:00Z'), active: true, retry_count: 0, consecutive_failures: 0 };
    assert.equal(applyScheduledOutcome(d, { ok: false, error: new Error('503'), now, computeNext, cfg }).outcome, 'retry');
    assert.equal(d.active, true);
    d.retry_count = 2;
    const r = applyScheduledOutcome(d, { ok: false, error: new Error('503'), now, computeNext, cfg });
    assert.equal(r.outcome, 'paused');
    assert.equal(d.active, false);
    assert.match(d.paused_reason, /one-time run failed/);
  });
  it('a cron that can no longer be evaluated switches the schedule off instead of looping', () => {
    const d = { cadence_type: 'cron', cron_expression: 'garbage', timezone: NY, active: true };
    applyScheduledOutcome(d, { ok: true, now, computeNext, cfg });
    assert.equal(d.active, false);
  });
});
