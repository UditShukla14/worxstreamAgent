/**
 * Schedule persistence MCP tools exposed to Nova.
 * Nova remains the planner/executor; these tools only persist cadence,
 * delivery settings, and the saved user intent.
 */

import { z } from 'zod';
import { registerTool } from '../../mcp/server.js';
import { getWorxstreamContext } from '../../config/index.js';
import { getRequestTimezone } from '../../request/requestContext.js';
import ScheduleDefinition from '../models/ScheduleDefinition.js';
import ScheduleRun from '../models/ScheduleRun.js';
import {
  queueScheduleDefinition,
} from '../schedules/engine.js';
import {
  MAX_ACTIVE_FLOW_SCHEDULES,
  SUPPORTED_FLOW_TYPES,
  computeFlowNextRunAt,
  computeScheduledNextRunAt,
  describeScheduleCadence,
  parseLocalTime,
  isFlowRecipe,
  normalizeCadenceType,
} from '../schedules/flowEngine.js';
import { validateCadenceInput } from '../schedules/cronSchedule.js';
import { validateRunSettings } from '../schedules/scheduleSettings.js';
import { resolveMarkupRate } from '../../analytics/novaWallet.js';
import { isE164 } from '../../services/telnyxClient.js';
import {
  activeQuery,
  definitionToApi,
  runDetailToApi,
  runToApi,
  loadRunCharges,
} from '../schedules/presenters.js';

function asText(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

/** Nova schedules are per (company_id, user_id), same as conversations. */
function ownerFilter(companyId, userId, extra = {}) {
  return {
    company_id: String(companyId),
    user_id: String(userId),
    ...extra,
  };
}

function parseRecipients(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item).trim()).filter(Boolean);
}

function normalizeScheduleId(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/^['"`]+|['"`,.]+$/g, '');
}

function resolveChannel(input) {
  const raw = String(input.channel || 'email').toLowerCase().trim();
  return raw === 'sms' ? 'sms' : 'email';
}

function parseStringList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => String(item).trim().toLowerCase()).filter(Boolean);
}

function parseSteps(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((step) => {
      if (!step || typeof step !== 'object') return null;
      const type = String(step.type || '').toLowerCase().trim();
      if (type === 'invoice_report' || type === 'report') {
        return {
          type: 'invoice_report',
          period: String(step.period || 'today').toLowerCase().trim(),
          key: step.key ? String(step.key) : undefined,
          label: step.label ? String(step.label) : undefined,
        };
      }
      if (type === 'tool') {
        const tool = String(step.tool || '').trim();
        if (!tool) return null;
        return {
          type: 'tool',
          tool,
          args: step.args && typeof step.args === 'object' ? step.args : {},
          as: step.as ? String(step.as) : undefined,
          key: step.key ? String(step.key) : undefined,
          label: step.label ? String(step.label) : undefined,
        };
      }
      if (type === 'compose' || type === 'deliver' || type === 'send') {
        return {
          type: type === 'send' ? 'deliver' : type,
          key: step.key ? String(step.key) : undefined,
          label: step.label ? String(step.label) : undefined,
        };
      }
      return null;
    })
    .filter(Boolean);
}

function clampUtcHour(value, fallback) {
  const hour = Number(value);
  if (!Number.isFinite(hour)) return fallback;
  return Math.min(23, Math.max(0, Math.round(hour)));
}

/** Cadence fields for the new cron / one-time / manual schedules; null when the request is the older kind. */
function buildExtendedCadenceFields(input, flow, cloneSource = null) {
  const type = input.cron_expression != null ? 'cron'
    : input.fire_at != null ? 'once'
      : normalizeCadenceType(input.cadence_type ?? cloneSource?.cadence_type ?? flow.cadence_type ?? 'interval');
  if (type !== 'cron' && type !== 'once' && type !== 'manual') return null;
  flow.cadence_type = type;
  return {
    cadence_type: type,
    cron_expression: type === 'cron'
      ? String(input.cron_expression ?? cloneSource?.cron_expression ?? '').trim()
      : null,
    fire_at: type === 'once' ? new Date(input.fire_at ?? cloneSource?.fire_at) : null,
    interval_days: null,
    run_at_hour_utc: null,
    run_at_local_time: null,
    day_of_month: null,
    run_at_hour_local: null,
    run_window_start_utc: null,
    run_window_end_utc: null,
    timezone: flow.timezone,
  };
}

function buildCadenceFields(input, flow, cloneSource = null) {
  const extended = buildExtendedCadenceFields(input, flow, cloneSource);
  if (extended) return extended;
  return { ...buildLegacyCadenceFields(input, flow, cloneSource), cron_expression: null, fire_at: null };
}

function buildLegacyCadenceFields(input, flow, cloneSource = null) {
  const cadence_type = normalizeCadenceType(
    input.cadence_type ?? cloneSource?.cadence_type ?? flow.cadence_type ?? 'interval',
  );
  flow.cadence_type = cadence_type;

  if (cadence_type === 'hourly') {
    return {
      cadence_type,
      interval_days: null,
      run_at_hour_utc: null,
      run_at_local_time: null,
      day_of_month: null,
      run_at_hour_local: null,
      run_window_start_utc: clampUtcHour(
        input.run_window_start_utc
          ?? cloneSource?.run_window_start_utc
          ?? 0,
        0,
      ),
      run_window_end_utc: clampUtcHour(
        input.run_window_end_utc
          ?? cloneSource?.run_window_end_utc
          ?? 23,
        23,
      ),
      timezone: flow.timezone,
    };
  }

  if (cadence_type === 'monthly') {
    return {
      cadence_type,
      interval_days: Math.min(
        90,
        Math.max(1, Math.round(Number(
          input.interval_days ?? cloneSource?.interval_days ?? 1,
        ) || 1)),
      ),
      run_at_hour_utc: clampUtcHour(
        input.run_at_hour_utc ?? cloneSource?.run_at_hour_utc ?? 23,
        23,
      ),
      run_at_local_time: null,
      day_of_month: Math.min(
        28,
        Math.max(1, Math.round(Number(
          input.day_of_month ?? cloneSource?.day_of_month ?? 1,
        ) || 1)),
      ),
      run_at_hour_local: clampUtcHour(
        input.run_at_hour_local ?? cloneSource?.run_at_hour_local ?? 9,
        9,
      ),
      run_window_start_utc: null,
      run_window_end_utc: null,
      timezone: flow.timezone,
    };
  }

  // Local wall-clock time wins: the UTC hour is kept only as a derived legacy value.
  const localRaw = input.run_at_local_time ?? (
    input.run_at_hour_utc != null ? null : cloneSource?.run_at_local_time
  );
  const localTime = parseLocalTime(localRaw);
  let utcHour = clampUtcHour(
    input.run_at_hour_utc ?? cloneSource?.run_at_hour_utc ?? 23,
    23,
  );
  if (localTime) {
    utcHour = computeFlowNextRunAt({
      cadence_type: 'interval',
      interval_days: 1,
      run_at_local_time: `${localTime.hour}:${String(localTime.minute).padStart(2, '0')}`,
      timezone: flow.timezone,
    }).getUTCHours();
  }
  return {
    cadence_type: 'interval',
    interval_days: Math.min(
      90,
      Math.max(1, Math.round(Number(
        input.interval_days ?? cloneSource?.interval_days ?? 1,
      ) || 1)),
    ),
    run_at_hour_utc: utcHour,
    run_at_local_time: localTime
      ? `${String(localTime.hour).padStart(2, '0')}:${String(localTime.minute).padStart(2, '0')}`
      : null,
    day_of_month: null,
    run_at_hour_local: null,
    run_window_start_utc: null,
    run_window_end_utc: null,
    timezone: flow.timezone,
  };
}

function buildFlow(input) {
  const timezone = String(input.timezone || getRequestTimezone() || 'UTC').trim() || 'UTC';
  const channel = resolveChannel(input);
  const cadenceType = normalizeCadenceType(input.cadence_type || 'interval');
  const periods = parseStringList(input.periods);
  const metrics = parseStringList(input.metrics);
  const steps = parseSteps(input.steps);
  const prompt = String(input.prompt || input.intent || '').trim();
  const messageIntent = String(input.message || '').trim();
  const requestedIntent = prompt || messageIntent;
  const engineHint = String(input.engine || '').toLowerCase().trim();
  const messageTemplate = String(
    input.message_template || input.body || '',
  ).trim();
  // Nova owns execution. Keep the original request as the durable intent so
  // every tick starts a fresh Nova turn and can plan against current data.
  const looksLikeInvoiceBriefing = /\b(invoice|sales|revenue|amount\s*paid|paid|sales\s+briefing|financial\s+briefing)\b/i.test(requestedIntent);
  const wantsProcess = engineHint === 'process'
    || engineHint === 'flow'
    || engineHint === 'steps'
    || steps.length > 0
    || periods.length > 0
    || metrics.length > 0
    || String(input.data_source || '').toLowerCase() === 'invoice_report'
    || looksLikeInvoiceBriefing;
  const inferredPeriods = periods.length
    ? periods
    : [
      /\b(today|daily|day)\b/i.test(requestedIntent) ? 'today' : null,
      /\b(month[- ]to[- ]date|mtd|month)\b/i.test(requestedIntent) ? 'mtd' : null,
      /\b(quarter[- ]to[- ]date|qtd|quarter)\b/i.test(requestedIntent) ? 'qtd' : null,
    ].filter(Boolean);
  const inferredMetrics = metrics.length
    ? metrics
    : [
      /\b(sales|revenue|invoiced|cumulative)\b/i.test(requestedIntent) ? 'sales' : null,
      /\b(amount\s*paid|paid|payments?)\b/i.test(requestedIntent) ? 'amount_paid' : null,
    ].filter(Boolean);
  const wantsInvoiceProcess = wantsProcess && (
    String(input.data_source || '').toLowerCase() === 'invoice_report'
    || inferredPeriods.length > 0
    || inferredMetrics.length > 0
    || looksLikeInvoiceBriefing
  );
  const requestedPrompt = requestedIntent
    || '';

  const flow = {
    recipients: parseRecipients(input.recipients),
    channel,
    timezone,
    cadence_type: cadenceType,
    subject_template: String(input.subject_template || input.subject || '').trim(),
    message_template: messageTemplate,
  };

  if (wantsProcess || requestedIntent) {
    flow.engine = 'nova';
    if (steps.length) flow.steps = steps;
    if (inferredPeriods.length) flow.periods = inferredPeriods;
    if (inferredMetrics.length) flow.metrics = inferredMetrics;
    if (input.scope != null) flow.scope = String(input.scope).trim() || 'company_totals';
    if (wantsInvoiceProcess) flow.data_source = 'invoice_report';
    if (requestedPrompt) {
      flow.prompt = requestedPrompt;
      flow.intent = requestedPrompt;
    } else {
      flow.prompt = [
        'Run the scheduled data task using the appropriate live Worxstream tools.',
        inferredPeriods.length ? `Periods: ${inferredPeriods.join(', ')}.` : '',
        inferredMetrics.length ? `Metrics: ${inferredMetrics.join(', ')}.` : '',
        'Return a concise result suitable for delivery to the schedule recipient.',
      ].filter(Boolean).join(' ');
    }
  } else if (messageTemplate) {
    // Send-only reminder (no agent turn)
    flow.engine = 'send_only';
  }

  return flow;
}

function validateRecipientsForChannel(channel, recipients) {
  if (!recipients.length) {
    return channel === 'sms'
      ? 'recipients required (E.164 phone numbers)'
      : 'recipients required (email addresses)';
  }
  if (channel === 'sms') {
    const bad = recipients.filter((r) => !isE164(r));
    if (bad.length) {
      return `Invalid phone recipients (need E.164 like +15551234567): ${bad.slice(0, 3).join(', ')}`;
    }
    return null;
  }
  const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const bad = recipients.filter((r) => !emailRe.test(r));
  if (bad.length) {
    return `Invalid email recipients: ${bad.slice(0, 3).join(', ')}`;
  }
  return null;
}

export function registerScribeTools() {
  registerTool(
    'scribe_create_schedule',
    {
      title: 'Create Scribe Schedule',
      description:
        'Persist a recurring Nova task. Nova plans and executes the task fresh on every tick using live tools, '
        + 'then the schedule delivers the response. Required: name, channel, recipients, and the user intent '
        + '(or legacy periods/metrics), plus cadence. Optional subject_template. '
        + 'Send-only reminders may use message_template without Nova. '
        + 'Confirm name, channel, recipients, prompt, cadence before calling.',
      inputSchema: {
        name: z.string().describe('Schedule display name'),
        description: z.string().optional().describe('Optional description'),
        flow_type: z
          .enum(['scheduled_message', 'sales_email_briefing'])
          .optional()
          .describe('Use scheduled_message (sales_email_briefing is a legacy alias)'),
        channel: z
          .enum(['email', 'sms'])
          .optional()
          .describe('Delivery channel (default email). sms → E.164 recipients via Telnyx'),
        recipients: z
          .array(z.string())
          .min(1)
          .describe('Emails when channel=email; E.164 phones when channel=sms'),
        prompt: z
          .string()
          .optional()
          .describe(
            'The user intent Nova should execute fresh on every scheduled tick.',
          ),
        intent: z.string().optional().describe('Alias for prompt'),
        engine: z
          .enum(['nova', 'process', 'send_only'])
          .optional()
          .describe('Use nova for agent execution; process is accepted only for legacy schedules.'),
        subject_template: z
          .string()
          .optional()
          .describe('Email subject (also used as SMS label). Supports {{date}} {{name}}'),
        message_template: z
          .string()
          .optional()
          .describe('Frozen body for send-only reminders (no Nova turn).'),
        steps: z
          .array(z.record(z.string(), z.any()))
          .optional()
          .describe('Frozen execution steps: tool or invoice_report, followed by compose and deliver.'),
        periods: z
          .array(z.string())
          .optional()
          .describe('Invoice report windows: today, mtd, qtd'),
        metrics: z
          .array(z.string())
          .optional()
          .describe('Invoice metrics: sales, amount_paid'),
        scope: z.string().optional().describe('Legacy label e.g. company_totals'),
        data_source: z.string().optional().describe('Legacy: invoice_report'),
        timezone: z.string().optional().describe('IANA timezone, e.g. America/New_York'),
        cadence_type: z
          .enum(['interval', 'monthly', 'hourly', 'cron', 'once', 'manual'])
          .optional()
          .describe('PREFERRED: set cron_expression (recurring) or fire_at (one time) and leave this out. interval (default), monthly, hourly, cron, once, or manual (only runs when started by hand).'),
        model: z
          .string()
          .optional()
          .describe('Optional: pin the model for this schedule\'s runs (exact id, e.g. a cheaper Haiku for a simple brief). Leave out to use the platform default; "" clears it.'),
        max_run_cost_usd: z
          .number()
          .optional()
          .describe('Optional: most ONE run may cost the company, in USD charged. The run stops when it reaches this. 0 removes the cap.'),
        cron_expression: z
          .string()
          .optional()
          .describe('Recurring schedule as a 5-field cron in the schedule timezone (NOT UTC), e.g. "0 9 * * 1-5" = weekdays 9:00 AM, "30 8 * * 1" = Mondays 8:30 AM, "0 7 1 * *" = 1st of each month 7:00 AM. Minimum interval 15 minutes.'),
        fire_at: z
          .string()
          .optional()
          .describe('One-time run: ISO 8601 timestamp WITH timezone offset, e.g. "2026-12-10T15:00:00-05:00". Runs once, then the schedule switches itself off. Never use cron for a one-time task.'),
        interval_days: z.number().optional().describe('When cadence_type=interval: every N days'),
        run_at_local_time: z
          .string()
          .optional()
          .describe('PREFERRED for interval cadence: local wall-clock time "HH:MM" (24h) in the schedule timezone, e.g. "19:00" for 7 PM. Server handles UTC and DST.'),
        run_at_hour_utc: z.number().optional().describe('Legacy: UTC hour 0-23. Do NOT use for user-stated times; use run_at_local_time.'),
        run_window_start_utc: z
          .number()
          .optional()
          .describe('When cadence_type=hourly: inclusive UTC start hour 0-23 (e.g. 14 = 9am ET)'),
        run_window_end_utc: z
          .number()
          .optional()
          .describe('When cadence_type=hourly: inclusive UTC end hour 0-23 (e.g. 22 = 5pm ET)'),
        day_of_month: z.number().optional().describe('When cadence_type=monthly: 1-28'),
        run_at_hour_local: z
          .number()
          .optional()
          .describe('When cadence_type=monthly: local hour 0-23 in timezone'),
        conversation_id: z.string().optional().describe('Nova conversation id that created this'),
        clone_from_schedule_id: z
          .string()
          .optional()
          .describe('Optional existing schedule id to clone; preserves its Nova intent and cadence'),
        active: z.boolean().optional().describe('Start active (default true)'),
      },
      capabilities: { domain: 'scribe', action: 'create', safety: 'write' },
    },
    async (input) => {
      const { companyId, userId } = getWorxstreamContext();
      const flowType = String(input.flow_type || 'scheduled_message');
      if (!SUPPORTED_FLOW_TYPES.has(flowType)) {
        return asText({
          success: false,
          error: `Unsupported flow_type. Supported: ${[...SUPPORTED_FLOW_TYPES].join(', ')}`,
        });
      }
      let cloneSource = null;
      if (input.clone_from_schedule_id) {
        const cloneId = normalizeScheduleId(input.clone_from_schedule_id);
        cloneSource = await ScheduleDefinition.findOne(activeQuery(
          ownerFilter(companyId, userId, { _id: cloneId }),
        ));
        if (!cloneSource) {
          return asText({ success: false, error: 'Clone source schedule not found' });
        }
      }
      const sourceFlow = cloneSource?.flow && typeof cloneSource.flow === 'object'
        ? cloneSource.flow
        : {};
      const cadenceError = validateCadenceInput({
        cadence_type: input.cadence_type,
        cron_expression: input.cron_expression,
        fire_at: input.fire_at,
        timezone: input.timezone ?? cloneSource?.timezone ?? sourceFlow.timezone ?? getRequestTimezone(),
      });
      if (cadenceError) return asText({ success: false, error: cadenceError });
      const settingsError = validateRunSettings(input, { markupRate: await resolveMarkupRate(companyId) });
      if (settingsError) return asText({ success: false, error: settingsError });
      const flow = buildFlow({
        ...sourceFlow,
        ...input,
        recipients: input.recipients ?? sourceFlow.recipients,
        prompt: input.prompt ?? sourceFlow.prompt ?? sourceFlow.intent,
        intent: input.intent ?? sourceFlow.intent ?? sourceFlow.prompt,
        periods: input.periods ?? sourceFlow.periods,
        metrics: input.metrics ?? sourceFlow.metrics,
        subject_template: input.subject_template ?? sourceFlow.subject_template,
        timezone: input.timezone ?? cloneSource?.timezone ?? sourceFlow.timezone,
        cadence_type: input.cadence_type ?? cloneSource?.cadence_type ?? sourceFlow.cadence_type,
      });
      const hasNova = flow.engine === 'nova' && Boolean(flow.prompt);
      const hasProcess = Boolean(
        (flow.steps && flow.steps.length)
        || (flow.periods && flow.periods.length)
        || (flow.metrics && flow.metrics.length)
        || flow.data_source === 'invoice_report',
      );
      if (!hasNova && !flow.message_template && !hasProcess) {
        return asText({
          success: false,
          error:
            'A recurring Nova schedule must include the user intent, legacy periods/metrics, '
            + 'or message_template for a send-only reminder.',
        });
      }
      const recipientError = validateRecipientsForChannel(flow.channel, flow.recipients);
      if (recipientError) {
        return asText({ success: false, error: recipientError });
      }

      const activeCount = await ScheduleDefinition.countDocuments(activeQuery(
        ownerFilter(companyId, userId, { kind: 'flow_recipe', active: true }),
      ));
      const active = input.active !== false;
      if (active && activeCount >= MAX_ACTIVE_FLOW_SCHEDULES) {
        return asText({
          success: false,
          error: `Active schedule limit reached (${MAX_ACTIVE_FLOW_SCHEDULES}). Pause or delete one first.`,
        });
      }

      const cadenceFields = buildCadenceFields(input, flow, cloneSource);

      const doc = await ScheduleDefinition.create({
        company_id: String(companyId),
        user_id: String(userId),
        name: String(input.name || cloneSource?.name || '').trim(),
        description: String(input.description ?? cloneSource?.description ?? '').trim(),
        kind: 'flow_recipe',
        source: 'nova',
        conversation_id: input.conversation_id ? String(input.conversation_id) : null,
        flow_type: flowType === 'sales_email_briefing' ? 'scheduled_message' : flowType,
        flow,
        model: String(input.model ?? cloneSource?.model ?? '').trim(),
        max_run_cost_usd: Number(input.max_run_cost_usd ?? cloneSource?.max_run_cost_usd) > 0
          ? Number(input.max_run_cost_usd ?? cloneSource?.max_run_cost_usd)
          : null,
        ...cadenceFields,
        active,
        next_run_at: computeFlowNextRunAt(cadenceFields),
      });
      // The jitter is derived from the document id, which only exists now.
      doc.next_run_at = computeScheduledNextRunAt(doc);
      await doc.save();

      return asText({
        success: true,
        message:
          `Scribe owns schedule "${doc.name}" `
          + `(${flow.channel}, ${cadenceFields.cadence_type}`
          + `${flow.engine === 'nova' ? ', Nova agent each tick' : ''}).`,
        data: definitionToApi(doc),
      });
    },
  );

  registerTool(
    'scribe_list_schedules',
    {
      title: 'List Scribe Schedules',
      description:
        'List Scribe schedules for this user+company (same scope as conversations).',
      inputSchema: {
        kind: z
          .enum(['flow_recipe', 'criteria_report', 'all'])
          .optional()
          .describe('Filter by kind (default flow_recipe)'),
        active_only: z.boolean().optional().describe('Only active schedules'),
        limit: z.number().optional().describe('Max rows (default 25)'),
      },
      capabilities: { domain: 'scribe', action: 'list', safety: 'read' },
    },
    async (input = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      const kind = input.kind || 'flow_recipe';
      const filter = ownerFilter(companyId, userId);
      if (kind !== 'all') filter.kind = kind;
      if (input.active_only) filter.active = true;
      const q = activeQuery(filter);
      const limit = Math.min(50, Math.max(1, Number(input.limit) || 25));
      const rows = await ScheduleDefinition.find(q).sort({ updated_at: -1 }).limit(limit);
      return asText({
        success: true,
        count: rows.length,
        data: rows.map(definitionToApi),
      });
    },
  );

  registerTool(
    'scribe_pause_schedule',
    {
      title: 'Pause Scribe Schedule',
      description: 'Pause a Scribe schedule so the tick skips it until resumed.',
      inputSchema: {
        schedule_id: z.string().describe('Schedule id from scribe_list_schedules / create'),
      },
      capabilities: { domain: 'scribe', action: 'update', safety: 'write' },
    },
    async ({ schedule_id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const doc = await ScheduleDefinition.findOne(activeQuery(
        ownerFilter(companyId, userId, { _id: schedule_id }),
      ));
      if (!doc) return asText({ success: false, error: 'Schedule not found' });
      doc.active = false;
      await doc.save();
      return asText({ success: true, data: definitionToApi(doc) });
    },
  );

  registerTool(
    'scribe_resume_schedule',
    {
      title: 'Resume Scribe Schedule',
      description: 'Resume a paused Scribe schedule and recompute next_run_at.',
      inputSchema: {
        schedule_id: z.string().describe('Schedule id'),
      },
      capabilities: { domain: 'scribe', action: 'update', safety: 'write' },
    },
    async ({ schedule_id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const doc = await ScheduleDefinition.findOne(activeQuery(
        ownerFilter(companyId, userId, { _id: schedule_id }),
      ));
      if (!doc) return asText({ success: false, error: 'Schedule not found' });
      if (isFlowRecipe(doc)) {
        const activeCount = await ScheduleDefinition.countDocuments(activeQuery(
          ownerFilter(companyId, userId, {
            kind: 'flow_recipe',
            active: true,
            _id: { $ne: doc._id },
          }),
        ));
        if (activeCount >= MAX_ACTIVE_FLOW_SCHEDULES) {
          return asText({
            success: false,
            error: `Active schedule limit reached (${MAX_ACTIVE_FLOW_SCHEDULES})`,
          });
        }
      }
      doc.active = true;
      doc.retry_count = 0;
      doc.consecutive_failures = 0;
      doc.paused_reason = '';
      doc.paused_at = null;
      doc.next_run_at = computeScheduledNextRunAt(doc);
      await doc.save();
      return asText({ success: true, data: definitionToApi(doc) });
    },
  );

  registerTool(
    'scribe_delete_schedule',
    {
      title: 'Delete Scribe Schedule',
      description: 'Soft-delete a Scribe schedule (stops future runs). Run history is kept.',
      inputSchema: {
        schedule_id: z.string().describe('Schedule id'),
      },
      capabilities: { domain: 'scribe', action: 'delete', safety: 'write' },
    },
    async ({ schedule_id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const doc = await ScheduleDefinition.findOne(
        ownerFilter(companyId, userId, { _id: schedule_id }),
      );
      if (!doc) return asText({ success: false, error: 'Schedule not found' });
      doc.deleted_at = new Date();
      doc.active = false;
      await doc.save();
      return asText({ success: true, data: { id: String(doc._id) } });
    },
  );

  registerTool(
    'scribe_update_schedule',
    {
      title: 'Update Scribe Schedule',
      description:
        'Update a Scribe schedule (name, channel, recipients, prompt, message, cadence). '
        + 'Does not change flow_type. Use the exact id from scribe_list_schedules; '
        + 'for multiple schedules, call once per id and never send an empty schedule_id.',
      inputSchema: {
        schedule_id: z.string().optional().describe('Exact schedule id from scribe_list_schedules'),
        name: z.string().optional(),
        description: z.string().optional(),
        channel: z.enum(['email', 'sms']).optional(),
        recipients: z.array(z.string()).optional(),
        prompt: z.string().optional().describe('Nova work prompt each tick'),
        engine: z.enum(['nova', 'process', 'send_only']).optional(),
        subject_template: z.string().optional(),
        message_template: z.string().optional(),
        steps: z.array(z.record(z.string(), z.any())).optional(),
        periods: z.array(z.string()).optional(),
        metrics: z.array(z.string()).optional(),
        scope: z.string().optional(),
        data_source: z.string().optional(),
        timezone: z.string().optional(),
        cadence_type: z.enum(['interval', 'monthly', 'hourly', 'cron', 'once', 'manual']).optional(),
        model: z.string().optional().describe('Pin the model for this schedule\'s runs (exact id). "" clears it.'),
        max_run_cost_usd: z.number().optional().describe('Most ONE run may cost, in USD charged. 0 removes the cap.'),
        cron_expression: z.string().optional().describe('5-field cron in the schedule timezone, e.g. "0 9 * * 1-5". Switches the schedule to cron.'),
        fire_at: z.string().optional().describe('One-time run: ISO 8601 with timezone offset. Switches the schedule to one-time.'),
        interval_days: z.number().optional(),
        run_at_local_time: z
          .string()
          .optional()
          .describe('Local wall-clock time "HH:MM" (24h) in the schedule timezone, e.g. "19:00" for 7 PM. Use this for any time the user states.'),
        run_at_hour_utc: z.number().optional().describe('Legacy UTC hour; prefer run_at_local_time.'),
        run_window_start_utc: z.number().optional()
          .describe('When cadence_type=hourly: inclusive UTC start hour 0-23'),
        run_window_end_utc: z.number().optional()
          .describe('When cadence_type=hourly: inclusive UTC end hour 0-23'),
        day_of_month: z.number().optional(),
        run_at_hour_local: z.number().optional(),
        active: z.boolean().optional(),
      },
      capabilities: { domain: 'scribe', action: 'update', safety: 'write' },
    },
    async (input) => {
      const { companyId, userId } = getWorxstreamContext();
      const scheduleId = normalizeScheduleId(input.schedule_id);
      if (!/^[a-f\d]{24}$/i.test(scheduleId)) {
        const available = await ScheduleDefinition.find(activeQuery(
          ownerFilter(companyId, userId, { kind: 'flow_recipe' }),
        )).select({ _id: 1, name: 1, active: 1 }).sort({ updated_at: -1 }).limit(25).lean();
        return asText({
          success: false,
          error: 'A valid schedule_id or schedule_ids value is required. Use ids from scribe_list_schedules; do not send an empty id.',
          data: available.map((row) => ({
            id: String(row._id),
            name: row.name,
            active: row.active !== false,
          })),
        });
      }
      const doc = await ScheduleDefinition.findOne(activeQuery(
        ownerFilter(companyId, userId, { _id: scheduleId }),
      ));
      if (!doc) return asText({ success: false, error: 'Schedule not found' });
      if (!isFlowRecipe(doc)) {
        return asText({
          success: false,
          error: 'scribe_update_schedule only supports flow_recipe schedules',
        });
      }

      const before = definitionToApi(doc);
      const requested = Object.keys(input).filter((k) => k !== 'schedule_id' && input[k] != null);

      if (input.name != null) doc.name = String(input.name).trim();
      if (input.description != null) doc.description = String(input.description).trim();
      if (input.active != null) doc.active = Boolean(input.active);

      const flow = { ...(doc.flow && typeof doc.flow === 'object' ? doc.flow : {}) };
      if (input.channel != null) {
        flow.channel = String(input.channel).toLowerCase() === 'sms' ? 'sms' : 'email';
      }
      if (input.recipients) flow.recipients = parseRecipients(input.recipients);
      if (input.timezone != null) {
        flow.timezone = String(input.timezone).trim() || 'UTC';
        doc.timezone = flow.timezone;
      }
      if (input.subject_template != null) {
        flow.subject_template = String(input.subject_template).trim();
      }
      if (input.message_template != null) {
        flow.message_template = String(input.message_template).trim();
      }
      if (input.prompt != null) {
        const nextPrompt = String(input.prompt).trim();
        if (nextPrompt) {
          flow.prompt = nextPrompt;
          flow.intent = nextPrompt;
        } else {
          delete flow.prompt;
          delete flow.intent;
        }
      }
      if (input.engine != null) {
        const requestedEngine = String(input.engine).toLowerCase().trim();
        flow.engine = requestedEngine === 'send_only' ? 'send_only' : 'nova';
      }
      if (input.steps != null) {
        const steps = parseSteps(input.steps);
        if (steps.length) {
          flow.steps = steps;
          flow.engine = 'nova';
        } else delete flow.steps;
      }
      if (input.periods != null) {
        const periods = parseStringList(input.periods);
        if (periods.length) {
          flow.periods = periods;
          flow.engine = 'nova';
        } else delete flow.periods;
      }
      if (input.metrics != null) {
        const metrics = parseStringList(input.metrics);
        if (metrics.length) flow.metrics = metrics;
        else delete flow.metrics;
      }
      if (input.scope != null) flow.scope = String(input.scope).trim() || 'company_totals';
      if (input.data_source != null) {
        flow.data_source = String(input.data_source).trim().toLowerCase();
      }
      const hasFrozenWork = Boolean(
        (Array.isArray(flow.steps) && flow.steps.length)
        || (Array.isArray(flow.periods) && flow.periods.length)
        || (Array.isArray(flow.metrics) && flow.metrics.length)
        || flow.data_source === 'invoice_report',
      );
      if (flow.engine === 'send_only' && !flow.message_template) {
        return asText({
          success: false,
          error: 'Send-only schedules require a non-empty message_template.',
        });
      }
      const hasNovaIntent = Boolean(String(flow.prompt || flow.intent || '').trim());
      if (flow.engine !== 'send_only' && !hasFrozenWork && !hasNovaIntent) {
        return asText({
          success: false,
          error: 'A recurring Nova schedule requires the saved user intent or legacy periods/metrics.',
        });
      }
      const cadenceError = validateCadenceInput({
        cadence_type: input.cadence_type,
        cron_expression: input.cron_expression ?? (input.cadence_type === 'cron' ? doc.cron_expression : undefined),
        fire_at: input.fire_at ?? (input.cadence_type === 'once' && doc.fire_at ? doc.fire_at.toISOString() : undefined),
        timezone: input.timezone ?? doc.timezone,
      });
      if (cadenceError) return asText({ success: false, error: cadenceError });
      const settingsError = validateRunSettings(input, { markupRate: await resolveMarkupRate(doc.company_id) });
      if (settingsError) return asText({ success: false, error: settingsError });
      if (input.model != null) doc.model = String(input.model).trim();
      if (input.max_run_cost_usd != null) {
        doc.max_run_cost_usd = Number(input.max_run_cost_usd) > 0 ? Number(input.max_run_cost_usd) : null;
      }
      const cadenceInputChanged = input.cadence_type != null
        || input.cron_expression != null
        || input.fire_at != null
        || input.interval_days != null
        || input.run_at_hour_utc != null
        || input.run_at_local_time != null
        || input.run_window_start_utc != null
        || input.run_window_end_utc != null
        || input.day_of_month != null
        || input.run_at_hour_local != null;

      if (cadenceInputChanged) {
        const cadenceFields = buildCadenceFields(
          {
            cadence_type: input.cadence_type ?? doc.cadence_type,
            cron_expression: input.cron_expression,
            fire_at: input.fire_at,
            interval_days: input.interval_days,
            run_at_hour_utc: input.run_at_hour_utc,
            run_at_local_time: input.run_at_local_time,
            run_window_start_utc: input.run_window_start_utc,
            run_window_end_utc: input.run_window_end_utc,
            day_of_month: input.day_of_month,
            run_at_hour_local: input.run_at_hour_local,
          },
          flow,
          {
            cadence_type: doc.cadence_type,
            cron_expression: doc.cron_expression,
            fire_at: doc.fire_at,
            interval_days: doc.interval_days,
            run_at_hour_utc: doc.run_at_hour_utc,
            run_at_local_time: doc.run_at_local_time,
            run_window_start_utc: doc.run_window_start_utc,
            run_window_end_utc: doc.run_window_end_utc,
            day_of_month: doc.day_of_month,
            run_at_hour_local: doc.run_at_hour_local,
          },
        );
        Object.assign(doc, cadenceFields);
        // A new time re-arms a schedule that switched itself off (a one-time run that already fired).
        if (input.fire_at != null && input.active == null) {
          doc.active = true;
          doc.paused_reason = '';
          doc.paused_at = null;
          doc.consecutive_failures = 0;
        }
      }

      doc.flow = flow;
      doc.markModified('flow');
      // A changed timezone on a local-time schedule must move the run; a bare local time needs a timezone.
      doc.next_run_at = computeScheduledNextRunAt(doc);
      await doc.save();

      // Report what actually changed, from the saved document, so the model never claims more than was stored.
      const after = definitionToApi(doc);
      const fields = [
        'name', 'description', 'active', 'timezone', 'model', 'maxRunCostUsd', 'cadenceType', 'cronExpression', 'fireAt', 'intervalDays',
        'runAtLocalTime', 'runAtHourUtc', 'runWindowStartUtc', 'runWindowEndUtc',
        'dayOfMonth', 'runAtHourLocal', 'nextRunAt',
      ];
      const changed = fields.filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
      const flowFields = ['channel', 'recipients', 'prompt', 'subject_template', 'message_template', 'engine'];
      flowFields.forEach((f) => {
        if (JSON.stringify((before.flow || {})[f]) !== JSON.stringify((after.flow || {})[f])) changed.push(`flow.${f}`);
      });
      const warnings = [];
      if (!changed.length) warnings.push('Nothing changed: every requested value already matched the saved schedule.');
      const timeRequested = input.run_at_local_time != null || input.run_at_hour_utc != null;
      const timeChanged = changed.some((f) => ['runAtLocalTime', 'runAtHourUtc', 'nextRunAt'].includes(f));
      if (timeRequested && !timeChanged) {
        warnings.push('A new run time was requested but the stored run time is unchanged.');
      }
      if (input.timezone != null && !timeRequested && after.runAtLocalTime == null && after.cadenceType === 'interval') {
        warnings.push(
          'Timezone was changed but this schedule still runs at a fixed UTC hour, so the run time did not move. '
          + 'Call again with run_at_local_time (e.g. "19:00") to set the time in the new timezone.',
        );
      }
      return asText({
        success: true,
        requested,
        changed,
        ...(warnings.length ? { warnings } : {}),
        summary: after.humanSummary,
        data: after,
      });
    },
  );

  registerTool(
    'scribe_run_schedule_now',
    {
      title: 'Run Scribe Schedule Now',
      description:
        'Trigger an immediate Scribe run of a frozen schedule (same flow as the tick). '
        + 'Returns a pending run id — check scribe_get_schedule_run for status/errors.',
      inputSchema: {
        schedule_id: z.string().describe('Schedule id'),
      },
      capabilities: { domain: 'scribe', action: 'create', safety: 'write' },
    },
    async ({ schedule_id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const doc = await ScheduleDefinition.findOne(activeQuery(
        ownerFilter(companyId, userId, { _id: schedule_id }),
      ));
      if (!doc) return asText({ success: false, error: 'Schedule not found' });
      let run;
      try {
        run = await queueScheduleDefinition(doc, {
          companyId: String(companyId),
          userId: String(userId),
          trigger: 'manual',
        });
      } catch (error) {
        if (error.code === 'run_in_progress') return asText({ success: false, error: error.message });
        throw error;
      }
      return asText({
        success: true,
        message: 'Run queued. Use scribe_get_schedule_run with the run id for status.',
        data: runDetailToApi(run),
      });
    },
  );

  registerTool(
    'scribe_list_schedule_runs',
    {
      title: 'List Scribe Schedule Runs',
      description:
        'List Mongo run logs for this user\'s schedules. Includes status, steps, errors.',
      inputSchema: {
        schedule_id: z.string().optional().describe('Filter by schedule id'),
        status: z.enum(['running', 'completed', 'error', 'partial', 'needs_input', 'skipped']).optional(),
        limit: z.number().optional().describe('Max rows (default 20)'),
      },
      capabilities: { domain: 'scribe', action: 'list', safety: 'read' },
    },
    async (input = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      // Scope via owned definitions (legacy runs may omit user_id).
      const ownedDefs = await ScheduleDefinition.find(
        activeQuery(ownerFilter(companyId, userId)),
      ).select('_id').lean();
      const ownedIds = ownedDefs.map((d) => d._id);
      if (!ownedIds.length) {
        return asText({ success: true, count: 0, data: [] });
      }
      const base = {
        company_id: String(companyId),
        definition_id: { $in: ownedIds },
      };
      if (input.schedule_id) {
        const owned = ownedDefs.find((d) => String(d._id) === String(input.schedule_id));
        if (!owned) return asText({ success: false, error: 'Schedule not found' });
        base.definition_id = owned._id;
      }
      if (input.status) base.status = input.status;
      const limit = Math.min(50, Math.max(1, Number(input.limit) || 20));
      const rows = await ScheduleRun.find(activeQuery(base))
        .sort({ generated_at: -1 })
        .limit(limit);
      const charges = await loadRunCharges(rows).catch(() => null);
      return asText({
        success: true,
        count: rows.length,
        data: rows.map((r) => runToApi(r, charges)),
      });
    },
  );

  registerTool(
    'scribe_get_schedule_run',
    {
      title: 'Get Scribe Schedule Run',
      description:
        'Get one schedule run log from Mongo (steps, delivery, error_message / failed_step).',
      inputSchema: {
        run_id: z.string().describe('Run id from list or run_now'),
      },
      capabilities: { domain: 'scribe', action: 'get', safety: 'read' },
    },
    async ({ run_id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const doc = await ScheduleRun.findOne(activeQuery({
        _id: run_id,
        company_id: String(companyId),
      }));
      if (!doc) return asText({ success: false, error: 'Run not found' });
      const owned = await ScheduleDefinition.findOne(activeQuery(
        ownerFilter(companyId, userId, { _id: doc.definition_id }),
      ));
      if (!owned) return asText({ success: false, error: 'Run not found' });
      return asText({ success: true, data: runDetailToApi(doc) });
    },
  );
}
