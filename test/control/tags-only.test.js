/** Policy checks and verdicts are switched off: a new estimate is only tagged. Database, hydration and model are faked. */
import { describe, it, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';
delete process.env.GOVERNANCE_POLICY_CHECKS;

const { policyChecksEnabled } = await import('../../src/governance/policyChecks.js');
const { runTagsOnly } = await import('../../src/governance/pipeline/tagsOnlyRun.js');
const { acceptGovernanceEvent } = await import('../../src/governance/pipeline/ingest.js');
const ProcessedEvent = (await import('../../src/governance/models/ProcessedEvent.js')).default;

afterEach(() => mock.restoreAll());

describe('policy check switch', () => {
  it('is off unless GOVERNANCE_POLICY_CHECKS is "on"', () => {
    assert.equal(policyChecksEnabled(), false);
    process.env.GOVERNANCE_POLICY_CHECKS = 'on';
    assert.equal(policyChecksEnabled(), true);
    delete process.env.GOVERNANCE_POLICY_CHECKS;
  });
  it('ignores events there is nothing to do for', async () => {
    mock.method(ProcessedEvent, 'create', async () => ({}));
    const r = await acceptGovernanceEvent({ event_type: 'invoice.created', company_id: 'c1', event_id: 'e1' });
    assert.deepEqual([r.accepted, r.skipped, r.pipeline], [false, true, []]);
  });
});

describe('tags-only run', () => {
  const fake = (tagging, live) => {
    const saved = [];
    const seen = [];
    return {
      saved,
      seen,
      deps: {
        createRun: async (fields) => { const doc = { ...fields, save: async () => { saved.push({ ...doc }); } }; saved.push({ ...doc }); return doc; },
        hydrate: async ({ payload }) => ({ payload, snapshot: { enrichment: live ? { from_api: live } : {} } }),
        tag: async (args) => { seen.push(args); return tagging; },
      },
    };
  };
  const event = { event_type: 'estimate.created', event_id: 'e1', company_id: 'c1', user_id: '7', payload: { id: 1, customNumber: 'E-1' } };

  it('stores the tags with no checks, verdicts or alerts', async () => {
    const f = fake({ status: 'generated', tags: ['Vendor: Mitsubishi'], note: '', tokens: 90 });
    const r = await runTagsOnly(event, f.deps);
    const run = f.saved.at(-1);
    assert.deepEqual([run.policy_checks, run.steps, run.tags, run.tag_status, run.total_tokens, run.status], [false, [], ['Vendor: Mitsubishi'], 'generated', 90, 'pass']);
    assert.deepEqual([r.status, r.alerts], ['pass', []]);
  });
  it('marks a run that could not be tagged as an error and keeps the reason', async () => {
    const f = fake({ status: 'skipped', tags: [], note: 'No credit.', tokens: 0 });
    await runTagsOnly(event, f.deps);
    assert.deepEqual([f.saved.at(-1).status, f.saved.at(-1).tag_note], ['error', 'No credit.']);
  });
  it('tags from the live record when the webhook carried almost nothing', async () => {
    const f = fake({ status: 'none', tags: [], note: '', tokens: 1 }, { id: 1, sections: [{ items: [] }] });
    await runTagsOnly(event, f.deps);
    assert.ok(f.seen[0].payload.sections);
  });
  it('does nothing for other events', async () => {
    const f = fake({});
    const r = await runTagsOnly({ ...event, event_type: 'estimate.updated' }, f.deps);
    assert.deepEqual([r.skipped, f.saved.length], [true, 0]);
  });
});
