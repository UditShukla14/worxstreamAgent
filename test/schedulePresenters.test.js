import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { definitionToApi, runToApi } from '../src/nova/schedules/presenters.js';
import ScheduleRun from '../src/nova/models/ScheduleRun.js';

const id = () => new mongoose.Types.ObjectId();

describe('schedule presenters', () => {
  it('exposes retry and pause state on a definition', () => {
    const api = definitionToApi({
      _id: id(), company_id: '1', kind: 'flow_recipe', flow_type: 'scheduled_message', name: 'n', flow: { channel: 'email' },
      retry_count: 1, consecutive_failures: 3, last_error: 'boom', paused_reason: 'Paused automatically', paused_at: new Date('2026-12-05T00:00:00Z'),
      active: false, updated_at: new Date(),
    });
    assert.equal(api.retryCount, 1);
    assert.equal(api.consecutiveFailures, 3);
    assert.equal(api.pausedReason, 'Paused automatically');
    assert.equal(api.pausedAt, '2026-12-05T00:00:00.000Z');
  });

  it('exposes needs_input, skip reason, due time and charged cost on a run', () => {
    const run = new ScheduleRun({
      company_id: '1', definition_id: id(), status: 'needs_input', needs_input_question: 'Which branch?',
      period_start: new Date(), period_end: new Date(), due_at: new Date('2026-12-05T14:00:00Z'),
    });
    const charges = new Map([[String(run._id), 1.234567]]);
    const api = runToApi(run, charges);
    assert.equal(api.status, 'needs_input');
    assert.equal(api.needsInputQuestion, 'Which branch?');
    assert.equal(api.dueAt, '2026-12-05T14:00:00.000Z');
    assert.equal(api.chargedUsd, 1.234567);
    assert.equal(runToApi(run).chargedUsd, null);
  });

  it('accepts the skipped status', () => {
    const run = new ScheduleRun({
      company_id: '1', definition_id: id(), status: 'skipped', skip_reason: 'nova_credits_exhausted',
      period_start: new Date(), period_end: new Date(),
    });
    assert.equal(run.validateSync(), undefined);
    assert.equal(runToApi(run).skipReason, 'nova_credits_exhausted');
  });
});
