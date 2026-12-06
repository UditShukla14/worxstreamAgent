/**
 * The pipeline while policy checks are off: a new estimate gets business tags. No catalog, verdicts or alerts.
 */
import { randomUUID } from 'crypto';
import PipelineRun from '../models/PipelineRun.js';
import { AEGIS_AGENT_KEY } from '../agents/definitions.js';
import { entityLabelFromPayload } from './contextBuilder.js';
import { generateEstimateTags, shouldTagEvent } from './estimateTags.js';
import { hydrateSharedContext } from './hydrate.js';

export async function runTagsOnly(event, { createRun = (fields) => PipelineRun.create(fields), hydrate = hydrateSharedContext, tag = generateEstimateTags } = {}) {
  const eventType = String(event.event_type || '').trim();
  const eventId = String(event.event_id || `evt_${randomUUID()}`);
  if (!shouldTagEvent(eventType)) return { skipped: true, reason: 'policy_checks_off', event_type: eventType, event_id: eventId };

  const companyId = String(event.company_id);
  const userId = event.user_id != null ? String(event.user_id) : '';
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const runId = `run_${randomUUID()}`;
  const startedAt = Date.now();
  const run = await createRun({
    company_id: companyId,
    run_id: runId,
    event_id: eventId,
    event_type: eventType,
    entity_label: entityLabelFromPayload(payload, eventType),
    user_id: userId,
    payload,
    pipeline: [AEGIS_AGENT_KEY],
    execution_mode: 'single',
    plan_reason: 'Tags only: policy checks are off',
    policy_checks: false,
    steps: [],
    status: 'running',
    timestamp: event.timestamp ? new Date(event.timestamp) : new Date(),
  });

  const hydrated = await hydrate({ eventType, payload });
  // A sparse webhook carries little more than an id: the live record fills the gaps.
  const full = { ...(hydrated.snapshot?.enrichment?.from_api || {}), ...hydrated.payload };
  const tagging = await tag({ companyId, userId, payload: full });

  run.payload = full;
  run.entity_label = entityLabelFromPayload(full, eventType);
  run.tags = tagging.tags;
  run.tag_status = tagging.status;
  run.tag_note = tagging.note;
  run.total_tokens = tagging.tokens;
  run.total_duration_ms = Date.now() - startedAt;
  run.status = tagging.status === 'generated' || tagging.status === 'none' ? 'pass' : 'error';
  await run.save();
  console.log(`🏷️  Run ${runId}: ${tagging.status} (${tagging.tags.length} tags)`);
  return { skipped: false, runId, eventId, eventType, status: run.status, mode: 'single', steps: 0, alerts: [], totalDurationMs: run.total_duration_ms };
}
