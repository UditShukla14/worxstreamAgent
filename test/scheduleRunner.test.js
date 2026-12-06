import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import ScheduleRun from '../src/nova/models/ScheduleRun.js';
import { queueBackgroundRun, assertNoRunInProgress, applyProgressStep } from '../src/nova/schedules/runner.js';
import { buildScheduledAgentMessage, resolveRunCostCapUsd } from '../src/nova/schedules/novaEngine.js';
import { computeFlowNextRunAt, computeScheduledNextRunAt } from '../src/nova/schedules/flowEngine.js';

const realFindOne = ScheduleRun.findOne;
afterEach(() => { ScheduleRun.findOne = realFindOne; });
const stubRunning = (live) => {
  ScheduleRun.findOne = () => ({ select: () => ({ lean: async () => (live ? { _id: 'r1' } : null) }) });
};
const def = () => ({ _id: new mongoose.Types.ObjectId(), company_id: '1', user_id: '2', name: 'n', saved: 0, async save() { this.saved += 1; } });

describe('delivery note (replaces the hidden contract)', () => {
  it('keeps the saved task first and untouched', () => {
    const task = 'Send each employee their own open estimates.\nOne email per person.';
    const msg = buildScheduledAgentMessage(task, { channel: 'email', recipients: ['a@x.com', 'b@x.com'], subject: 'Brief' });
    assert.ok(msg.startsWith(task));
  });
  it('is short and never says "exactly once" (it used to contradict per-person tasks)', () => {
    const msg = buildScheduledAgentMessage('T', { channel: 'email', recipients: ['a@x.com'], subject: 'S' });
    const overhead = msg.length - 'T'.length;
    assert.ok(overhead < 450, `delivery note is ${overhead} chars`);
    assert.doesNotMatch(msg, /exactly once/i);
    assert.match(msg, /follow the task/i);
    assert.match(msg, /nothing to report/i);
    assert.match(msg, /send_email to \["a@x.com"\], subject "S"/);
  });
  it('sms uses the first recipient; other channels do not call a delivery tool', () => {
    assert.match(buildScheduledAgentMessage('T', { channel: 'sms', recipients: ['+15551234567'] }), /send_sms to "\+15551234567"/);
    assert.doesNotMatch(buildScheduledAgentMessage('T', { channel: 'webhook' }), /send_email|send_sms/);
  });
});

describe('one run at a time', () => {
  it('refuses a manual run while another is live', async () => {
    stubRunning(true);
    await assert.rejects(() => assertNoRunInProgress(def()), (e) => e.code === 'run_in_progress');
    await assert.rejects(
      () => queueBackgroundRun({ definition: def(), options: { trigger: 'manual' }, createRun: async () => ({}), fill: async () => {} }),
      (e) => e.code === 'run_in_progress',
    );
  });
  it('allows a manual run when nothing is live, and fills it in the background', async () => {
    stubRunning(false);
    const d = def();
    let filled = false;
    const run = await queueBackgroundRun({
      definition: d, options: { trigger: 'manual', apiToken: 't' },
      createRun: async (meta) => ({ id: 'r', status: 'running', meta }),
      fill: async () => { filled = true; },
    });
    assert.equal(run.meta.trigger, 'manual');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(filled, true);
    assert.equal(d.saved, 1);
  });
  it('a scheduled trigger is not blocked by the manual guard (the scheduler lease covers it)', async () => {
    stubRunning(true);
    const run = await queueBackgroundRun({
      definition: def(), options: { trigger: 'scheduled', apiToken: 't' },
      createRun: async () => ({ id: 'r', status: 'completed' }), fill: async () => {},
    });
    assert.equal(run.id, 'r');
  });
  it('refuses a run for another company', async () => {
    stubRunning(false);
    await assert.rejects(() => queueBackgroundRun({
      definition: def(), options: { companyId: '999', trigger: 'manual' }, createRun: async () => ({}), fill: async () => {},
    }), /does not belong/);
  });
});

describe('shared helpers', () => {
  it('applyProgressStep upserts a step and keeps earlier detail', () => {
    const run = { progress: { phase: 'starting', steps: [] }, markModified() {} };
    applyProgressStep(run, { key: 'a', label: 'A', status: 'running', detail: 'd', phase: 'running' });
    applyProgressStep(run, { key: 'a', status: 'done' });
    assert.equal(run.progress.steps.length, 1);
    assert.equal(run.progress.steps[0].detail, 'd');
    assert.equal(run.progress.steps[0].status, 'done');
    assert.equal(run.progress.phase, 'running');
  });
});

describe('one next-run calculation for every kind', () => {
  it('criteria reports (no flow, UTC hour) get the same slot the old criteria function gave', () => {
    const criteria = { _id: new mongoose.Types.ObjectId(), kind: 'criteria_report', interval_days: 2, run_at_hour_utc: 6 };
    const from = new Date('2026-12-04T10:00:00Z');
    // old computeNextRunAt: HH:59:59 UTC today, or +interval_days when already past
    assert.equal(computeFlowNextRunAt(criteria, from).toISOString(), '2026-12-06T06:59:59.000Z');
    assert.equal(computeFlowNextRunAt({ ...criteria, run_at_hour_utc: 23 }, from).toISOString(), '2026-12-04T23:59:59.000Z');
    assert.equal(computeFlowNextRunAt({ interval_days: 1 }, from).toISOString(), '2026-12-04T23:59:59.000Z'); // default hour 23
  });
  it('and they get the same stable delay as flow schedules', () => {
    const criteria = { _id: new mongoose.Types.ObjectId(), interval_days: 1, run_at_hour_utc: 6 };
    const from = new Date('2026-12-04T10:00:00Z');
    const base = computeFlowNextRunAt(criteria, from);
    const next = computeScheduledNextRunAt(criteria, from, 900);
    assert.ok(next >= base && next - base < 900_000);
  });
  it('cap helper still behaves', () => {
    assert.equal(resolveRunCostCapUsd({ max_run_cost_usd: 6 }, 0.2, 8), 5);
  });
});
