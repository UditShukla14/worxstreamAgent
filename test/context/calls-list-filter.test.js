/**
 * Calls list tool must match the web Calls API filter shape
 * (useCallListData + processFilters + List.tsx quick/bulk update).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const callsPath = join(__dirname, '../../src/mcp/tools/calls.js');

describe('calls list tool API contract', () => {
  it('filters by started_at BETWEEN with array dates (not created_at comma string)', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(src.includes("db_attribute: 'started_at'"));
    assert.ok(src.includes("operator: 'BETWEEN'"));
    assert.ok(src.includes('value: [start, end]'));
    assert.ok(src.includes('started_from'));
    assert.ok(src.includes('started_to'));
    assert.ok(src.includes('/livekit/voice-agent/session-report/list'));
    // Must not send the broken created_at "from,to" string form
    assert.ok(!src.includes("db_attribute: 'created_at'"));
    assert.ok(!src.includes('value: `${from},${to}`'));
  });

  it('puts search under filter.search (min 3 chars) like processFilters', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(src.includes('filter.search'));
    assert.ok(src.includes('trimmedSearch.length >= 3'));
    assert.ok(!src.includes('data.search = search'));
  });

  it('supports status and outcome advance filters', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(src.includes("db_attribute: 'status'"));
    assert.ok(src.includes("db_attribute: 'outcome'"));
  });

  it('exposes bulk-update like the Calls list bulk action modal', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(src.includes('bulk_update_call_sessions'));
    assert.ok(src.includes('/livekit/voice-agent/session-report/bulk-update'));
  });

  it('passes list API rows through (no client-side field stripping)', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(!src.includes('compactCallListRow'));
    assert.ok(src.includes('JSON.stringify(result)'));
    assert.ok(!src.includes('JSON.stringify(result, null, 2)'));
  });
});

describe('calls report tool', () => {
  it('aggregates every row and compacts the sample', async () => {
    const { summarizeCallRows, compactCallRow } = await import('../../src/mcp/tools/calls.js');
    const rows = [
      { id: 1, startedAt: '2026-11-30T10:00:00Z', status: '2', outcome: '1', sentiment: 'positive', durationMs: 60000, assignedTo: { name: 'Ann' } },
      { id: 2, startedAt: '2026-11-30T11:00:00Z', status: '2', outcome: null, sentiment: 'negative', durationMs: 120000, assignedTo: null },
      { id: 3, startedAt: '2026-11-29T09:00:00Z', status: '3', outcome: '1', durationMs: null, summary: 'x'.repeat(500) },
    ];
    const s = summarizeCallRows(rows);
    assert.equal(s.total_calls, 3);
    assert.equal(s.avg_duration_sec, 90);
    assert.equal(s.total_duration_sec, 180);
    assert.deepEqual(s.by_status[0], { value: '2', count: 2 });
    assert.deepEqual(s.by_day, [{ date: '2026-11-29', count: 1 }, { date: '2026-11-30', count: 2 }]);
    assert.equal(compactCallRow(rows[2]).summary.length, 100);
    assert.equal(compactCallRow(rows[0]).assignedTo, 'Ann');
  });

  it('pages server-side and the agent is told to use it for reports', () => {
    const src = readFileSync(callsPath, 'utf8');
    assert.ok(src.includes("'get_call_sessions_report'"));
    assert.ok(src.includes('REPORT_MAX_CALLS'));
    assert.ok(src.includes('page_size'));
    assert.ok(src.includes('DEFAULT_CALLS_PAGE_SIZE = 50'));
    const defs = readFileSync(join(__dirname, '../../src/nova/agents/agentDefinitions.js'), 'utf8');
    assert.ok(defs.includes('get_call_sessions_report ONCE'));
  });
});

describe('app-filter labels', () => {
  it('maps option ids to labels like web filterSelectOptions', async () => {
    const { filterOptionLabels } = await import('../../src/mcp/tools/calls.js');
    assert.deepEqual(filterOptionLabels({ options: [{ id: 2, label: 'Open' }, { id: 3, name: 'Done' }] }), { 2: 'Open', 3: 'Done' });
    assert.deepEqual(filterOptionLabels({ options: { 1: 'Won' } }), { 1: 'Won' });
    assert.deepEqual(filterOptionLabels(undefined), {});
  });
});
