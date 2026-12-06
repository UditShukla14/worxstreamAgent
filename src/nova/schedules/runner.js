/**
 * Shared run plumbing for every schedule kind (flow recipes and criteria reports):
 * request credentials, progress steps, background queueing, and the "one run at a time" guard.
 * Both engines used to carry their own copies of these.
 */

import { runWithRequestContext } from '../../request/requestContext.js';
import { readEnvApiToken } from '../../utils/worxstreamCredentials.js';
import { config } from '../../config/index.js';
import ScheduleRun from '../models/ScheduleRun.js';

export async function withDefinitionCredentials(definition, options, fn) {
  const apiToken = String(options.apiToken || readEnvApiToken() || '').trim();
  if (!apiToken) {
    throw new Error('WORXSTREAM_API_TOKEN (or options.apiToken) is required for scheduled runs.');
  }
  return runWithRequestContext(
    {
      companyId: String(definition.company_id),
      userId: String(options.userId || definition.user_id || ''),
      apiToken,
      // A scheduled run is a fresh evaluation: tool adapters bypass interactive-read caches.
      freshData: true,
    },
    fn,
  );
}

/** Serialize mongoose saves: parallel progress updates must not call save() concurrently. */
const runSaveQueues = new WeakMap();

export function enqueueRunMutation(run, mutate) {
  const previous = runSaveQueues.get(run) || Promise.resolve();
  const next = previous.then(async () => {
    await mutate();
  });
  runSaveQueues.set(run, next.catch(() => {}));
  return next;
}

export function applyProgressStep(run, { key, label, status, detail, phase, output_summary }) {
  if (!run.progress?.steps) {
    run.progress = { phase: 'starting', steps: [] };
  }
  const steps = run.progress.steps;
  const index = steps.findIndex((step) => step.key === key);
  const next = {
    key,
    label: label ?? (index >= 0 ? steps[index].label : key),
    status,
    detail: detail ?? (index >= 0 ? steps[index].detail : ''),
    output_summary: output_summary !== undefined
      ? output_summary
      : (index >= 0 ? steps[index].output_summary : undefined),
    at: new Date(),
  };
  if (index >= 0) steps[index] = next;
  else steps.push(next);
  if (phase) run.progress.phase = phase;
  run.markModified('progress');
}

export async function upsertProgressStep(run, update) {
  return enqueueRunMutation(run, async () => {
    applyProgressStep(run, update);
    await run.save();
  });
}

/** A 'running' row older than the lease is a crashed run, not a live one. */
function liveRunCutoff(now = new Date()) {
  return new Date(now.getTime() - (config.schedules.leaseMinutes + 15) * 60_000);
}

export async function findRunInProgress(definition, now = new Date()) {
  return ScheduleRun.findOne({
    definition_id: definition._id,
    status: 'running',
    started_at: { $gte: liveRunCutoff(now) },
  }).select('_id started_at').lean();
}

export async function assertNoRunInProgress(definition) {
  const live = await findRunInProgress(definition);
  if (live) {
    const error = new Error('This schedule already has a run in progress. Wait for it to finish.');
    error.code = 'run_in_progress';
    throw error;
  }
}

/**
 * Start a run in the background and return the pending run row immediately.
 * Manual runs are refused while another run of the same schedule is live.
 * @param {{ definition: object, options?: object, createRun: (meta: object) => Promise<object>, fill: (run: object) => Promise<void> }} args
 */
export async function queueBackgroundRun({ definition, options = {}, createRun, fill }) {
  const companyId = String(options.companyId || definition.company_id);
  if (String(definition.company_id) !== companyId) {
    throw new Error('Schedule does not belong to this company.');
  }
  const trigger = options.trigger === 'scheduled' ? 'scheduled' : 'manual';
  if (trigger === 'manual') await assertNoRunInProgress(definition);
  const run = await createRun({ companyId, userId: options.userId || definition.user_id, trigger });

  setImmediate(() => {
    withDefinitionCredentials(definition, options, async () => {
      await fill(run);
      // Cadence is advanced by the scheduler for scheduled runs; a manual run leaves the schedule alone.
      definition.last_run_at = new Date();
      await definition.save();
    }).catch(async (error) => {
      console.error(`❌ Run failed (${definition.name}):`, error instanceof Error ? error.message : error);
      if (run.status === 'running') {
        run.status = 'error';
        run.error_message = error instanceof Error ? error.message : String(error);
        run.error_stack = error instanceof Error ? (error.stack || '') : '';
        run.finished_at = new Date();
        await upsertProgressStep(run, {
          key: 'finalize',
          status: 'error',
          detail: run.error_message,
          phase: 'done',
        }).catch(() => {});
      }
    });
  });

  return run;
}
