import mongoose from 'mongoose';

/**
 * Scribe schedule definition.
 * kind=criteria_report — Control Tower missing-fields / negative-profit scans.
 * kind=flow_recipe — Nova-originated frozen messages (scheduled_message, email|sms).
 *
 * Collection kept as `reportdefinitions` for existing Mongo data.
 */
const scheduleDefinitionSchema = new mongoose.Schema({
  company_id: { type: String, required: true, index: true },
  user_id: { type: String, required: true },
  name: { type: String, required: true },
  description: { type: String, default: '' },

  kind: {
    type: String,
    enum: ['criteria_report', 'flow_recipe'],
    default: 'criteria_report',
    index: true,
  },
  /** Nova chat that created this schedule (flow recipes). */
  source: {
    type: String,
    enum: ['control_tower', 'nova'],
    default: 'control_tower',
  },
  conversation_id: { type: String, default: null },

  // ── criteria_report fields ──────────────────────────────────────────
  entity_types: {
    type: [String],
    enum: ['estimate', 'invoice'],
    default: ['estimate', 'invoice'],
  },
  criteria_type: {
    type: String,
    enum: ['missing_fields', 'negative_profit'],
    required: false,
    default: null,
  },
  criteria_fields: { type: [String], default: [] },

  // ── flow_recipe fields ─────────────────────────────────────────────
  /** e.g. scheduled_message (legacy: sales_email_briefing) */
  flow_type: { type: String, default: null },
  /**
   * Frozen flow config — re-executed identically each run; only date-bound
   * values change. Shape depends on flow_type.
   */
  flow: { type: mongoose.Schema.Types.Mixed, default: null },

  // ── cadence (shared) ───────────────────────────────────────────────
  /**
   * interval = every N days at run_at_hour_utc;
   * monthly = day_of_month at run_at_hour_local in timezone;
   * hourly = every hour in [run_window_start_utc, run_window_end_utc] (UTC, inclusive).
   */
  cadence_type: {
    type: String,
    enum: ['interval', 'monthly', 'hourly', 'cron', 'once', 'manual'],
    default: 'interval',
  },
  /** cadence_type=cron: 5-field cron in `timezone` (e.g. "0 9 * * 1-5"). */
  cron_expression: { type: String, default: null },
  /** cadence_type=once: the single moment this runs, after which the schedule switches itself off. */
  fire_at: { type: Date, default: null },
  /** Used when cadence_type=interval. Null for hourly. */
  interval_days: { type: Number, default: 1, min: 1, max: 90 },
  /** Used when cadence_type=interval. Null for hourly. */
  run_at_hour_utc: { type: Number, default: 23, min: 0, max: 23 },
  /** Inclusive UTC hour 0–23 when cadence_type=hourly (with run_window_end_utc). */
  run_window_start_utc: { type: Number, default: null, min: 0, max: 23 },
  /** Inclusive UTC hour 0–23 when cadence_type=hourly. */
  run_window_end_utc: { type: Number, default: null, min: 0, max: 23 },
  /** 1–28 for monthly cadence (avoids end-of-month drift). */
  day_of_month: { type: Number, default: null, min: 1, max: 28 },
  /** Local hour 0–23 when cadence_type=monthly (uses timezone). */
  run_at_hour_local: { type: Number, default: null, min: 0, max: 23 },
  /** Local wall-clock 'HH:MM' in `timezone` for interval cadence (DST-safe). Null = legacy run_at_hour_utc. */
  run_at_local_time: { type: String, default: null },
  /** IANA timezone for flow recipes (period labels + monthly local hour). */
  timezone: { type: String, default: 'UTC' },

  /** Optional model for this schedule's runs (a catalog id). Empty = the platform default. */
  model: { type: String, default: '' },
  /** Optional cap on what ONE run may cost the company, in billable USD. Null = the platform limit only. */
  max_run_cost_usd: { type: Number, default: null, min: 0 },
  active: { type: Boolean, default: true },
  /** Retries already used for the current period (reset on success / new period). */
  retry_count: { type: Number, default: 0 },
  /** Failed periods in a row; the schedule auto-pauses at the configured limit. */
  consecutive_failures: { type: Number, default: 0 },
  last_error: { type: String, default: '' },
  paused_reason: { type: String, default: '' },
  paused_at: { type: Date, default: null },
  last_run_at: { type: Date, default: null },
  next_run_at: { type: Date, default: null, index: true },
  deleted_at: { type: Date, default: null, index: true },
}, {
  timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' },
  collection: 'reportdefinitions',
});

scheduleDefinitionSchema.index({ company_id: 1, active: 1, next_run_at: 1 });
scheduleDefinitionSchema.index({ company_id: 1, kind: 1, active: 1 });
scheduleDefinitionSchema.index({ company_id: 1, user_id: 1, kind: 1, updated_at: -1 });

const ScheduleDefinition = mongoose.models.ScheduleDefinition
  || mongoose.model('ScheduleDefinition', scheduleDefinitionSchema);

export default ScheduleDefinition;
