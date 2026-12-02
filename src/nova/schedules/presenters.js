/**
 * How Scribe schedules and runs are queried and presented, shared by Nova's /schedules endpoints and the Scribe tools.
 */

import { describeScheduleCadence, resolveFlowSteps } from './flowEngine.js';

function activeQuery(filter) {
  return {
    $and: [
      filter,
      { $or: [{ deleted_at: { $exists: false } }, { deleted_at: null }] },
    ],
  };
}

function definitionToApi(doc) {
  const kind = doc.kind === 'flow_recipe' || doc.flow_type ? 'flow_recipe' : 'criteria_report';
  const flow = doc.flow && typeof doc.flow === 'object' ? { ...doc.flow } : null;
  if (flow && flow.engine === 'process' && (!Array.isArray(flow.steps) || flow.steps.length === 0)) {
    flow.steps = resolveFlowSteps(flow).map((step) => ({
      type: step.type,
      key: step.key,
      label: step.label,
      ...(step.period ? { period: step.period } : {}),
      ...(step.tool ? { tool: step.tool } : {}),
      ...(step.args ? { args: step.args } : {}),
      ...(step.as ? { as: step.as } : {}),
    }));
  }
  return {
    id: String(doc._id),
    companyId: String(doc.company_id),
    userId: doc.user_id != null && doc.user_id !== '' ? String(doc.user_id) : null,
    name: doc.name,
    description: doc.description || '',
    kind,
    source: doc.source || (kind === 'flow_recipe' ? 'nova' : 'control_tower'),
    conversationId: doc.conversation_id || null,
    entityTypes: doc.entity_types || [],
    criteriaType: doc.criteria_type || null,
    criteriaFields: doc.criteria_fields || [],
    flowType: doc.flow_type || null,
    flow,
    timezone: doc.timezone || 'UTC',
    cadenceType: doc.cadence_type || 'interval',
    intervalDays: doc.interval_days ?? null,
    runAtHourUtc: doc.run_at_hour_utc ?? null,
    runAtLocalTime: doc.run_at_local_time ?? null,
    humanSummary: describeScheduleCadence(doc),
    runWindowStartUtc: doc.run_window_start_utc ?? null,
    runWindowEndUtc: doc.run_window_end_utc ?? null,
    dayOfMonth: doc.day_of_month ?? null,
    runAtHourLocal: doc.run_at_hour_local ?? null,
    active: Boolean(doc.active),
    lastRunAt: doc.last_run_at ? new Date(doc.last_run_at).toISOString() : null,
    nextRunAt: doc.next_run_at ? new Date(doc.next_run_at).toISOString() : null,
    updatedAt: (doc.updated_at || doc.created_at || new Date()).toISOString(),
  };
}

function progressToApi(doc) {
  const progress = doc.progress || { phase: 'starting', steps: [] };
  return {
    phase: progress.phase || 'starting',
    steps: (progress.steps || []).map((step) => ({
      key: step.key,
      label: step.label,
      status: step.status,
      detail: step.detail || '',
      outputSummary: step.output_summary,
      at: step.at ? new Date(step.at).toISOString() : new Date().toISOString(),
    })),
  };
}

function deliveryToApi(doc) {
  const d = doc.delivery;
  if (!d || (!d.channel && !(d.to && d.to.length) && !d.subject && !d.status)) {
    return null;
  }
  return {
    channel: d.channel || '',
    to: Array.isArray(d.to) ? d.to : [],
    subject: d.subject || '',
    status: d.status || '',
    providerId: d.provider_id || '',
    detail: d.detail || '',
  };
}

function runToApi(doc) {
  return {
    id: String(doc._id),
    companyId: String(doc.company_id),
    definitionId: String(doc.definition_id),
    definitionName: doc.definition_name || '',
    kind: doc.kind || 'criteria_report',
    flowType: doc.flow_type || null,
    conversationId: doc.conversation_id || null,
    periodStart: new Date(doc.period_start).toISOString(),
    periodEnd: new Date(doc.period_end).toISOString(),
    status: doc.status,
    summary: doc.summary || { scanned: 0, matched: 0, estimates: 0, invoices: 0 },
    rowCount: Array.isArray(doc.rows) ? doc.rows.length : 0,
    errorMessage: doc.error_message || '',
    errorCode: doc.error_code || '',
    failedStep: doc.failed_step || '',
    startedAt: doc.started_at ? new Date(doc.started_at).toISOString() : null,
    finishedAt: doc.finished_at ? new Date(doc.finished_at).toISOString() : null,
    delivery: deliveryToApi(doc),
    generatedAt: (doc.generated_at || doc.created_at || new Date()).toISOString(),
    trigger: doc.trigger === 'scheduled' ? 'scheduled' : 'manual',
    progress: progressToApi(doc),
  };
}

function runDetailToApi(doc) {
  return {
    ...runToApi(doc),
    errorStack: doc.error_stack || '',
    rows: (doc.rows || []).map((row) => ({
      entityType: row.entity_type,
      entityId: row.entity_id,
      label: row.label,
      customerName: row.customer_name,
      reason: row.reason,
      snapshot: row.snapshot || {},
    })),
  };
}

export {
  definitionToApi,
  runToApi,
  runDetailToApi,
  activeQuery,
};
