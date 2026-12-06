/**
 * What happens to a schedule after a scheduled run ends.
 *
 * Modeled on Claude scheduled tasks: a run is judged on its own, the next run is always the next
 * cadence slot (a failure never pulls it earlier), transient failures get a few backed-off retries
 * inside the same period, and a schedule that keeps failing is paused and the owner is told, so it
 * cannot silently burn money. Manual runs never touch the schedule.
 */

import { config } from '../../config/index.js';

/** Error codes (set on the thrown Error) that a retry cannot fix and might make worse. */
const NON_RETRYABLE_CODES = new Set([
  'budget_exceeded',     // would just hit the same cap again, and part of the work may already be sent
  'not_deliverable',     // Nova needed a human (clarification / confirmation)
  'access_denied',       // credentials / permissions
  'credits_exhausted',
  'invalid_schedule',
  'partial_delivery',    // a retry would re-send to people who already got their message
]);
const NON_RETRYABLE_MESSAGE = /does not have access|unauthori[sz]ed|forbidden|\b40[13]\b|credit|missing flow\.prompt|not deliverable/i;

export function isRetryable(error) {
  if (error?.code && NON_RETRYABLE_CODES.has(error.code)) return false;
  const msg = error instanceof Error ? error.message : String(error || '');
  return !NON_RETRYABLE_MESSAGE.test(msg);
}

export function scheduleError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Mutates `definition` (caller saves). `computeNext(definition, from)` returns the next cadence slot.
 * @returns {{ outcome: 'ok'|'neutral'|'retry'|'failed'|'paused', pausedNow: boolean }}
 */
/** One-time schedules (and a cron that can no longer be evaluated) have no next slot: switch them off. */
function settleNext(definition, next) {
  definition.next_run_at = next;
  if (next == null && definition.cadence_type !== 'manual') definition.active = false;
}

export function applyScheduledOutcome(definition, { ok, error = null, neutral = false, now = new Date(), computeNext, cfg = config.schedules }) {
  if (neutral) {
    // needs_input: not a failure and not a success. Move on to the next slot, leave the counters alone.
    definition.last_run_at = now;
    definition.retry_count = 0;
    settleNext(definition, computeNext(definition, now));
    return { outcome: 'neutral', pausedNow: false };
  }
  if (ok) {
    definition.last_run_at = now;
    definition.retry_count = 0;
    definition.consecutive_failures = 0;
    definition.last_error = '';
    settleNext(definition, computeNext(definition, now));
    return { outcome: 'ok', pausedNow: false };
  }

  definition.last_error = String(error instanceof Error ? error.message : error || 'Run failed').slice(0, 500);
  const nextSlot = computeNext(definition, now);
  const hourly = definition.cadence_type === 'hourly';
  const used = Number(definition.retry_count) || 0;
  const backoff = cfg.retryBackoffMinutes || [];
  if (!hourly && isRetryable(error) && used < cfg.maxRetries) {
    const delayMin = backoff[Math.min(used, backoff.length - 1)] ?? 30;
    const retryAt = new Date(now.getTime() + delayMin * 60_000);
    // A retry must still land before the next regular slot, otherwise the slot itself is the retry.
    if (!nextSlot || retryAt < nextSlot) {
      definition.retry_count = used + 1;
      definition.next_run_at = retryAt;
      return { outcome: 'retry', pausedNow: false };
    }
  }

  definition.retry_count = 0;
  definition.consecutive_failures = (Number(definition.consecutive_failures) || 0) + 1;
  settleNext(definition, nextSlot);
  if (!definition.active && nextSlot == null) {
    definition.paused_at = now;
    definition.paused_reason = `The ${definition.cadence_type === 'once' ? 'one-time run' : 'schedule'} failed and was switched off. Last error: ${definition.last_error}`;
    return { outcome: 'paused', pausedNow: true };
  }
  const limit = hourly ? cfg.pauseAfterFailuresHourly : cfg.pauseAfterFailures;
  if (limit > 0 && definition.consecutive_failures >= limit) {
    definition.active = false;
    definition.paused_at = now;
    definition.paused_reason = `Paused automatically after ${definition.consecutive_failures} failed runs in a row. Last error: ${definition.last_error}`;
    return { outcome: 'paused', pausedNow: true };
  }
  return { outcome: 'failed', pausedNow: false };
}
