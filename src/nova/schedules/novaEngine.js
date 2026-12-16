/**
 * Nova schedule ticks: persist the user's intent → run a fresh Nova turn → send the reply.
 * The schedule stores cadence and delivery metadata; Nova plans and selects tools at fire time.
 */

import { runCoworkerTurn } from '../agents/coworkerPipeline.js';
import { config } from '../../config/index.js';
import { scheduleError } from './scheduleOutcome.js';
import { resolveMarkupRate } from '../../analytics/novaWallet.js';

/**
 * Provider-cost cap for one run: the platform limit, or the schedule's own cap if lower.
 * The schedule's cap is in billable dollars (what the company is charged), so convert with the company markup.
 */
export function resolveRunCostCapUsd(definition, markupRate = 0, platformCap = config.schedules.maxRunCostUsd) {
  const own = Number(definition?.max_run_cost_usd);
  if (!Number.isFinite(own) || own <= 0) return platformCap;
  return Math.min(platformCap, own / (1 + Math.max(0, markupRate)));
}

/**
 * True when this schedule should invoke Nova on each tick.
 */
export function isNovaScheduleFlow(flow = {}) {
  const engine = String(flow.engine || '').toLowerCase().trim();
  if (engine === 'send_only') return false;
  if (engine === 'nova') return true;

  // Legacy process definitions remain deterministic when they only contain
  // steps/periods. Once an intent is present, they are upgraded to a fresh
  // Nova execution without requiring a migration.
  const explicitIntent = String(flow.prompt || flow.intent || '').trim();
  if (engine === 'process') return Boolean(explicitIntent);
  if (engine) return false;
  return Boolean(explicitIntent);
}

export function resolveNovaPrompt(flow = {}) {
  const explicit = String(flow.prompt || flow.intent || '').trim();
  if (explicit) return explicit;

  // Compatibility for schedules created before Nova became the executor.
  // These descriptions are only a fallback; each run still lets Nova choose
  // and execute the tools against live data.
  const periods = Array.isArray(flow.periods) ? flow.periods.filter(Boolean).join(', ') : '';
  const metrics = Array.isArray(flow.metrics) ? flow.metrics.filter(Boolean).join(', ') : '';
  if (periods || metrics || flow.data_source === 'invoice_report') {
    return [
      'Run the scheduled data task using the appropriate live Worxstream tools.',
      periods ? `Periods: ${periods}.` : '',
      metrics ? `Metrics: ${metrics}.` : '',
      'Return a concise result suitable for delivery to the schedule recipient.',
    ].filter(Boolean).join(' ');
  }

  if (Array.isArray(flow.steps) && flow.steps.length > 0) {
    const tools = flow.steps
      .map((step) => step?.tool || step?.type)
      .filter(Boolean)
      .join(', ');
    return [
      'Execute the saved scheduled workflow using the appropriate live Worxstream tools.',
      tools ? `The previous workflow referenced: ${tools}.` : '',
      'Re-plan the task for the current data and return a concise result suitable for delivery.',
    ].filter(Boolean).join(' ');
  }

  return String(flow.message_template || flow.message || '').trim();
}

/**
 * What a scheduled run sends Nova: the saved task, exactly as written, plus ONE short delivery note built
 * from the schedule's structured fields (channel, recipients, subject). The task always wins: if it asks for
 * separate messages or other recipients, Nova follows the task.
 */
export function buildScheduledAgentMessage(
  prompt,
  {
    channel = 'email',
    name = 'Scheduled report',
    recipients = [],
    subject = '',
  } = {},
) {
  const base = String(prompt || '').trim();
  const channelName = String(channel || 'email').toLowerCase();
  const to = JSON.stringify(recipients);
  const nothing = 'If there is nothing to report, send nothing and say so in one sentence.';
  let note;
  if (channelName === 'sms') {
    note = `Delivery (authorized, scheduled): send plain text, under 1,400 characters, with send_sms to ${JSON.stringify(recipients[0] || '')}; do not draft or ask for confirmation. ${nothing}`;
  } else if (channelName === 'email') {
    note = `Delivery (authorized, scheduled): send with send_email to ${to}${subject ? `, subject "${subject}"` : ''}, body as clean HTML. If the task names other recipients or asks for separate messages, follow the task and send each message once. ${nothing}`;
  } else {
    note = `Delivery: reply in a format suitable for ${channelName.toUpperCase()}; the scheduler delivers your reply. Schedule: "${name}".`;
  }
  return [base, '', '---', note].join('\n');
}

function needsInputResult(conversationId, result, question) {
  return {
    needsInput: true,
    question: String(question).slice(0, 1000),
    response: '',
    conversationId: result?.conversation_id || conversationId,
    toolsUsed: [],
    delivered: false,
    sentCount: 0,
  };
}

export function novaScheduleSteps() {
  return [
    { type: 'nova_run', key: 'nova', label: 'Run Nova (same as chat, including delivery)' },
  ];
}

/**
 * Headless Nova turn — same pipeline as chat, frozen prompt as the user message.
 * @returns {{ response: string, conversationId: string, toolsUsed: string[] }}
 */
export async function runNovaScheduleTurn({
  definition,
  run,
  flow,
  companyId,
  userId,
  channel = 'email',
  recipients = [],
}) {
  const prompt = resolveNovaPrompt(flow);
  if (!prompt) {
    throw new Error('Nova schedule is missing flow.prompt');
  }
  const conversationId = `schedule:${definition._id}:${run._id}`;
  const markupRate = await resolveMarkupRate(companyId || definition.company_id).catch(() => 0);

  const result = await runCoworkerTurn({
    message: buildScheduledAgentMessage(prompt, {
      channel,
      name: definition.name,
      recipients,
      subject: flow.subject_template || flow.subject || definition.name,
    }),
    company_id: String(companyId || definition.company_id),
    user_id: String(userId || definition.user_id || ''),
    conversation_id: conversationId,
    sse: () => {},
    options: {
      streamFormatter: false,
      formatOutput: false,
      skipClarification: true,
      // Scheduled runs must use Nova's normal planning/tool-selection path.
      // The only frozen inputs are the saved intent and delivery metadata.
      skipExecutionPlan: false,
      autoExecutePlan: true,
      scheduledDelivery: true,
      freshConversation: true,
      oneToolAtATime: true,
      skipWriteConfirm: false,
      // Unattended runs get their own, larger budget than a chat turn (see config.schedules).
      maxContinueSlices: config.schedules.maxContinueSlices,
      turnCostCapUsd: resolveRunCostCapUsd(definition, markupRate),
      modelOverride: String(definition.model || '').trim() || undefined,
    },
  });
  const sentCount = Array.isArray(result?.toolsUsed)
    ? result.toolsUsed.filter((t) => (t?.name === 'send_email' || t?.name === 'send_sms') && t.success !== false).length
    : 0;

  // Nova needs a human (a question or a confirmation). Park the run as needs_input rather than failing it:
  // a retry would ask the same thing again and cost the same again.
  if (result?.type === 'clarification') {
    return needsInputResult(conversationId, result, result.clarification?.question
      || 'Nova needs you to clarify something before it can finish this scheduled task.');
  }
  if (result?.type === 'question') {
    return needsInputResult(conversationId, result, result.question);
  }
  if (result?.type === 'plan_clarify') {
    return needsInputResult(conversationId, result, String(result.response || result.formattedText || '').trim()
      || 'Nova needs you to confirm its plan before it can finish this scheduled task.');
  }
  if (result?.type === 'pending_confirmation') {
    return needsInputResult(conversationId, result,
      'Nova needs your approval before making a change. Open the conversation to review and approve it.');
  }
  if (result?.waiting_continue) {
    // Retrying would redo the work from scratch (and re-send what already went out), so this is final.
    throw scheduleError(
      `Nova hit the run budget mid-task (waiting_continue); ${sentCount} message(s) were sent before it stopped. `
      + 'Split the task into smaller schedules or raise SCHEDULE_MAX_RUN_COST_USD.',
      sentCount > 0 ? 'partial_delivery' : 'budget_exceeded',
    );
  }

  const response = String(
    result?.formattedText
    || result?.response
    || result?.rawText
    || '',
  ).trim();
  if (!response) {
    throw new Error('Nova returned an empty reply for this schedule run');
  }

  const toolsUsed = Array.isArray(result?.toolsUsed)
    ? result.toolsUsed.map((t) => (typeof t === 'string' ? t : t?.name)).filter(Boolean)
    : [];

  const deliveryTool = Array.isArray(result?.toolsUsed)
    ? result.toolsUsed.find((tool) => (
      (tool?.name === 'send_email' || tool?.name === 'send_sms')
      && tool.success !== false
    ))
    : null;
  // No send is a valid outcome ("nothing to report"): the run completes, recorded as not delivered,
  // instead of failing and being retried (and paid for) again.
  return {
    response,
    conversationId: result?.conversation_id || conversationId,
    toolsUsed,
    delivered: Boolean(deliveryTool),
    sentCount,
  };
}

/**
 * Adapt the same chat reply for the delivery channel (no redesign).
 * Email: keep HTML as-is, or wrap plain text.
 * SMS: plain text only.
 */
export function chatReplyForChannel(text, channel = 'email') {
  const raw = String(text || '').trim();
  if (!raw) return '';

  if (channel === 'sms') {
    let body = raw
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (body.length > 1400) body = `${body.slice(0, 1397)}...`;
    return body;
  }

  // Email: send the chat reply; wrap only if it has no markup.
  if (/<[a-z][\s\S]*>/i.test(raw)) return raw;
  return `<div style="font-family:system-ui,-apple-system,sans-serif;color:#222;line-height:1.5;white-space:pre-wrap;">${
    escapeHtml(raw)
  }</div>`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
