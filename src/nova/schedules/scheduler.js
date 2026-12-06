/**
 * Background scheduler for Scribe definitions (criteria reports + flow recipes).
 *
 * Each tick atomically CLAIMS due schedules (pushes next_run_at out by a lease), so a schedule never
 * overlaps itself and two server processes never run the same one. Claimed schedules run in parallel
 * (bounded), so one slow run no longer blocks the rest. When a run ends, applyScheduledOutcome decides
 * the next slot: next cadence on success, a few backed-off retries for transient failures, auto-pause
 * after repeated failures.
 */

import ScheduleDefinition from '../models/ScheduleDefinition.js';
import ScheduleRun from '../models/ScheduleRun.js';
import { executeScheduleDefinition } from './engine.js';
import { findRunInProgress } from './runner.js';
import { computeScheduledNextRunAt, isFlowRecipe } from './flowEngine.js';
import { applyScheduledOutcome } from './scheduleOutcome.js';
import { assertNovaCredits, NOVA_CREDIT_EXHAUSTED } from '../../analytics/novaWallet.js';
import { publishNotification } from '../../services/notificationHub.js';
import { config } from '../../config/index.js';

const TICK_MS = 60_000;
const MAX_CLAIM_PER_TICK = 20;
let timer = null;
let ticking = false;

// One cadence calculation for every kind of schedule (criteria reports use the same interval fields).
const computeNext = computeScheduledNextRunAt;

/** Atomically take one due schedule; returns null when nothing is due. */
async function claimNextDue(now) {
  const leaseMs = Math.max(1, config.schedules.leaseMinutes) * 60_000;
  return ScheduleDefinition.findOneAndUpdate(
    {
      active: true,
      $or: [{ deleted_at: { $exists: false } }, { deleted_at: null }],
      next_run_at: { $lte: now },
    },
    { $set: { next_run_at: new Date(now.getTime() + leaseMs) } },
    // new:false returns the document as it was, so next_run_at is still the time the run was DUE.
    { sort: { next_run_at: 1 }, new: false },
  );
}

/** Runs left in 'running' by a crash or deploy would look stuck forever. */
async function sweepStaleRuns(now) {
  const cutoff = new Date(now.getTime() - (config.schedules.leaseMinutes + 15) * 60_000);
  await ScheduleRun.updateMany(
    { status: 'running', started_at: { $lt: cutoff } },
    { $set: { status: 'error', error_message: 'Run was interrupted (server restart or timeout)', finished_at: now } },
  );
}

/** A slot that produced no run still leaves a row, so the history explains the gap. */
async function recordSkippedRun(definition, reason, dueAt) {
  const now = new Date();
  await ScheduleRun.create({
    company_id: String(definition.company_id),
    user_id: String(definition.user_id || ''),
    definition_id: definition._id,
    definition_name: definition.name,
    kind: isFlowRecipe(definition) ? 'flow_recipe' : 'criteria_report',
    flow_type: definition.flow_type,
    trigger: 'scheduled',
    status: 'skipped',
    skip_reason: reason,
    due_at: dueAt || now,
    period_start: dueAt || now,
    period_end: dueAt || now,
    started_at: now,
    finished_at: now,
    generated_at: now,
  }).catch((error) => console.error('❌ Could not record skipped run:', error.message));
}

async function recordOutcome(definition, result) {
  const { pausedNow } = applyScheduledOutcome(definition, { ...result, now: new Date(), computeNext });
  await definition.save();
  if (pausedNow) {
    console.warn(`⏸️  Schedule auto-paused: ${definition.name} (company ${definition.company_id}) — ${definition.last_error}`);
    void publishNotification({
      companyId: definition.company_id,
      userId: definition.user_id,
      type: 'agent.schedule_paused',
      title: `${definition.name} was paused`,
      body: definition.paused_reason.slice(0, 300),
      data: { scheduleId: String(definition._id) },
      idempotencyKey: `schedule-paused:${definition._id}:${definition.paused_at.getTime()}`,
    });
  }
}

async function runClaimed(definition) {
  const dueAt = definition.next_run_at instanceof Date ? definition.next_run_at : null;
  try {
    const gate = await assertNovaCredits(definition.company_id);
    if (!gate.ok) {
      console.warn(`⚠️  Scribe skipped (Nova credits exhausted): ${definition.name} (company ${definition.company_id}) [${NOVA_CREDIT_EXHAUSTED}]`);
      // Not the schedule's fault: skip to the next slot without counting a failure.
      await recordSkippedRun(definition, NOVA_CREDIT_EXHAUSTED, dueAt);
      definition.next_run_at = computeNext(definition, new Date());
      await definition.save();
      return;
    }
    if (await findRunInProgress(definition)) {
      // A manual run of this schedule is still going: skip this slot rather than run twice at once.
      await recordSkippedRun(definition, 'previous_run_in_progress', dueAt);
      definition.next_run_at = computeNext(definition, new Date());
      await definition.save();
      return;
    }
    const run = await executeScheduleDefinition(definition, { trigger: 'scheduled', dueAt });
    await recordOutcome(definition, run?.status === 'needs_input' ? { ok: true, neutral: true } : { ok: true });
    console.log(`📊 Scribe ${definition.kind === 'flow_recipe' ? 'flow' : 'report'} completed: ${definition.name} (company ${definition.company_id})`);
  } catch (error) {
    console.error(`❌ Scribe schedule failed: ${definition.name} (company ${definition.company_id}):`, error instanceof Error ? error.message : error);
    await recordOutcome(definition, { ok: false, error }).catch(async (saveError) => {
      console.error('❌ Could not record schedule outcome:', saveError);
      // Never leave it on the lease: fall back to the next regular slot.
      definition.next_run_at = computeNext(definition, new Date());
      await definition.save().catch(() => {});
    });
  }
}

let inFlight = 0;

async function tickScheduleScheduler() {
  if (ticking) return;
  ticking = true;
  try {
    const now = new Date();
    await sweepStaleRuns(now).catch(() => {});
    // Runs go in the background: a 6-minute run must not stop the next tick from claiming other schedules.
    const free = Math.min(MAX_CLAIM_PER_TICK, Math.max(1, config.schedules.concurrency) - inFlight);
    for (let i = 0; i < free; i += 1) {
      const doc = await claimNextDue(now);
      if (!doc) break;
      inFlight += 1;
      runClaimed(doc).finally(() => { inFlight -= 1; });
    }
  } finally {
    ticking = false;
  }
}

export function startScheduleScheduler() {
  if (timer) return;
  timer = setInterval(() => {
    tickScheduleScheduler().catch((error) => {
      console.error('❌ Report scheduler tick failed:', error);
    });
  }, TICK_MS);
  tickScheduleScheduler().catch((error) => {
    console.error('❌ Report scheduler initial tick failed:', error);
  });
  console.log('📊 Report scheduler started (Scribe — criteria + flow recipes)');
}

export function stopScheduleScheduler() {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}

export { tickScheduleScheduler };
