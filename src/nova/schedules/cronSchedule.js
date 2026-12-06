/**
 * Cron, one-time and manual cadences for schedules (Phase 2).
 *
 * A cron expression is the standard 5 fields (minute hour day-of-month month day-of-week), evaluated in the
 * schedule's own IANA timezone, so "9am weekdays" stays 9am across daylight-saving changes.
 * A one-time schedule runs once at `fire_at` and then switches itself off. A manual schedule never fires
 * on its own.
 */

import { CronExpressionParser } from 'cron-parser';

/** Fastest a recurring schedule may fire. Each run is a full agent turn, so this is also a cost guard. */
export const MIN_INTERVAL_MINUTES = 15;

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const OFFSET_RE = /(Z|[+-]\d{2}:?\d{2})$/i;

export function isValidTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return Boolean(tz);
  } catch {
    return false;
  }
}

function parseCron(expression, timeZone, currentDate) {
  return CronExpressionParser.parse(String(expression).trim(), {
    tz: timeZone || 'UTC',
    ...(currentDate ? { currentDate } : {}),
  });
}

/** Next fire time strictly after `from`, or null when the expression cannot be evaluated. */
export function nextCronRun(expression, timeZone = 'UTC', from = new Date()) {
  try {
    return parseCron(expression, timeZone, from).next().toDate();
  } catch {
    return null;
  }
}

/** The next `count` fire times, for showing "this will run on..." before saving. */
export function previewCronRuns(expression, timeZone = 'UTC', from = new Date(), count = 5) {
  try {
    const it = parseCron(expression, timeZone, from);
    return Array.from({ length: count }, () => it.next().toDate());
  } catch {
    return [];
  }
}

/** @returns {string|null} an error message, or null when the expression is acceptable. */
export function validateCron(expression, timeZone = 'UTC', minIntervalMinutes = MIN_INTERVAL_MINUTES) {
  const text = String(expression || '').trim();
  if (!text) return 'cron_expression is empty';
  if (text.split(/\s+/).length !== 5) {
    return 'cron_expression must have exactly 5 fields: minute hour day-of-month month day-of-week (e.g. "0 9 * * 1-5")';
  }
  if (timeZone && !isValidTimeZone(timeZone)) return `Unknown timezone "${timeZone}"`;
  let runs;
  try {
    runs = previewCronRuns(text, timeZone, new Date(), 12);
  } catch (error) {
    return `Invalid cron_expression: ${error.message}`;
  }
  if (runs.length === 0) return 'Invalid cron_expression (it never fires)';
  for (let i = 1; i < runs.length; i += 1) {
    if ((runs[i] - runs[i - 1]) / 60_000 < minIntervalMinutes) {
      return `This would run more often than every ${minIntervalMinutes} minutes, which is not allowed for scheduled tasks`;
    }
  }
  return null;
}

/**
 * Validate the cadence-related part of a create/update request.
 * `input` may carry cadence_type, cron_expression, fire_at and timezone.
 * @returns {string|null}
 */
export function validateCadenceInput(input = {}, now = new Date()) {
  const { cadence_type: type, cron_expression: cron, fire_at: fireAt, timezone } = input;
  if (cron != null && fireAt != null) return 'Use either cron_expression (recurring) or fire_at (one time), not both';
  if (timezone && !isValidTimeZone(timezone)) return `Unknown timezone "${timezone}"`;
  if (type === 'cron' && cron == null) return 'cron_expression is required when cadence_type is "cron"';
  if (cron != null) return validateCron(cron, timezone || 'UTC');
  if (type === 'once' && fireAt == null) return 'fire_at is required when cadence_type is "once"';
  if (fireAt != null) {
    const text = String(fireAt);
    if (!OFFSET_RE.test(text)) {
      return 'fire_at must be an ISO 8601 timestamp with a timezone offset, e.g. 2026-12-10T15:00:00-05:00';
    }
    const at = new Date(text);
    if (Number.isNaN(at.getTime())) return 'fire_at is not a valid date';
    if (at <= now) return 'fire_at must be in the future';
  }
  return null;
}

/**
 * Stable delay in seconds (0..maxSeconds-1) for a schedule, derived from its id: the same schedule always
 * gets the same offset, different schedules spread out. Same idea as Claude scheduled tasks (up to ~15 min).
 */
export function jitterSecondsFor(id, maxSeconds) {
  const max = Math.floor(Number(maxSeconds));
  if (!id || !Number.isFinite(max) || max <= 0) return 0;
  let hash = 0x811c9dc5; // FNV-1a
  for (const ch of String(id)) {
    hash ^= ch.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % max;
}

function two(n) {
  return String(n).padStart(2, '0');
}

function clock(hour, minute) {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${two(minute)} ${hour < 12 ? 'AM' : 'PM'}`;
}

function dayList(field) {
  if (field === '1-5') return 'Weekdays';
  if (field === '0,6' || field === '6,0') return 'Weekends';
  const days = [];
  for (const part of field.split(',')) {
    const range = part.match(/^(\d)-(\d)$/);
    if (range) {
      for (let d = Number(range[1]); d <= Number(range[2]); d += 1) days.push(d % 7);
    } else if (/^\d$/.test(part)) days.push(Number(part) % 7);
    else return null;
  }
  return days.length ? `Every ${days.map((d) => DAYS[d]).join(', ')}` : null;
}

/** Plain-language description of a cron expression, falling back to the raw expression. */
export function describeCron(expression, timeZone = 'UTC') {
  const text = String(expression || '').trim();
  const f = text.split(/\s+/);
  const raw = `Cron "${text}" (${timeZone})`;
  if (f.length !== 5) return raw;
  const [m, h, dom, mon, dow] = f;
  const fixedTime = /^\d+$/.test(m) && /^\d+$/.test(h);
  const at = fixedTime ? ` at ${clock(Number(h), Number(m))} ${timeZone}` : '';
  if (fixedTime && dom === '*' && mon === '*') {
    if (dow === '*') return `Every day${at}`;
    const days = dayList(dow);
    if (days) return `${days}${at}`;
  }
  if (fixedTime && /^\d+$/.test(dom) && mon === '*' && dow === '*') return `Monthly on day ${dom}${at}`;
  const step = m.match(/^\*\/(\d+)$/);
  if (step && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${step[1]} minutes`;
  if (/^\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every hour at :${two(Number(m))} (${timeZone})`;
  const range = h.match(/^(\d+)-(\d+)$/);
  if (/^\d+$/.test(m) && range && dom === '*' && mon === '*') {
    const days = dow === '*' ? 'Every day' : dayList(dow) || 'On selected days';
    return `${days}, hourly at :${two(Number(m))} from ${clock(Number(range[1]), 0)} to ${clock(Number(range[2]), 0)} ${timeZone}`;
  }
  return raw;
}

function dateInZone(date, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone, dateStyle: 'medium', timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export function describeOnce(fireAt, timeZone = 'UTC') {
  const at = fireAt ? new Date(fireAt) : null;
  return at && !Number.isNaN(at.getTime()) ? `Once on ${dateInZone(at, timeZone)} (${timeZone})` : 'Once';
}

/**
 * Equivalent cron for the older cadence fields, or null when they cannot be expressed
 * (an "every N days" interval has no exact cron form). Used for display and the editor; stored data is untouched.
 * @returns {{ cron: string, timezone: string }|null}
 */
export function legacyToCron(definition) {
  const cadence = String(definition.cadence_type || 'interval');
  const tz = String(definition.timezone || definition.flow?.timezone || 'UTC');
  if (cadence === 'monthly') {
    const hour = Number.isFinite(definition.run_at_hour_local) ? definition.run_at_hour_local : 9;
    return { cron: `0 ${hour} ${definition.day_of_month ?? 1} * *`, timezone: tz };
  }
  if (cadence === 'hourly') {
    const s = Number.isFinite(definition.run_window_start_utc) ? definition.run_window_start_utc : 0;
    const e = Number.isFinite(definition.run_window_end_utc) ? definition.run_window_end_utc : 23;
    const hours = s === e ? '*' : s < e ? `${s}-${e}` : `${s}-23,0-${e}`;
    return { cron: `0 ${hours} * * *`, timezone: 'UTC' };
  }
  if (cadence !== 'interval' || (definition.interval_days || 1) !== 1) return null;
  const local = String(definition.run_at_local_time || '').match(/^(\d{1,2}):(\d{2})$/);
  if (local) return { cron: `${Number(local[2])} ${Number(local[1])} * * *`, timezone: tz };
  return { cron: `0 ${Number.isFinite(definition.run_at_hour_utc) ? definition.run_at_hour_utc : 23} * * *`, timezone: 'UTC' };
}

/**
 * What a cadence will do, before it is saved: validation, a plain-language summary and the next run times.
 * Supports cron_expression, fire_at and manual (the cadences a form can create).
 */
export function previewCadence(body = {}, { jitterMaxSeconds = 0, now = new Date() } = {}) {
  const { cadence_type: type, cron_expression: cron, fire_at: fireAt } = body;
  const timezone = String(body.timezone || 'UTC');
  const invalid = (error) => ({ valid: false, error, summary: '', nextRuns: [] });
  const error = validateCadenceInput({ cadence_type: type, cron_expression: cron, fire_at: fireAt, timezone }, now);
  if (error) return invalid(error);
  let summary;
  let nextRuns = [];
  if (cron != null || type === 'cron') {
    summary = describeCron(cron, timezone);
    nextRuns = previewCronRuns(cron, timezone, now, 5).map((d) => d.toISOString());
  } else if (fireAt != null || type === 'once') {
    summary = describeOnce(fireAt, timezone);
    nextRuns = [new Date(fireAt).toISOString()];
  } else if (type === 'manual') {
    summary = 'Manual only (runs when you start it)';
  } else {
    return invalid('Preview supports cron_expression, fire_at and manual');
  }
  return { valid: true, error: '', summary, nextRuns, timezone, jitterMaxMinutes: Math.round(jitterMaxSeconds / 60) };
}
