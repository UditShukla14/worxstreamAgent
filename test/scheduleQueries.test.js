import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildListFilter, buildSort, paginationOf, parsePaging } from '../src/nova/schedules/scheduleQueries.js';
import router from '../src/nova/routes/agents.js';
import { previewCadence } from '../src/nova/schedules/cronSchedule.js';

const tenant = { company_id: '30000000021', user_id: '10000000067' };

describe('paging', () => {
  it('defaults, clamps and computes skip', () => {
    assert.deepEqual(parsePaging({}), { page: 1, pageSize: 20, skip: 0 });
    assert.deepEqual(parsePaging({ page: '3', page_size: '25' }), { page: 3, pageSize: 25, skip: 50 });
    assert.equal(parsePaging({ page_size: '9999' }).pageSize, 100);
    assert.equal(parsePaging({ page: '-4', page_size: '0' }).page, 1);
    assert.equal(parsePaging({ page: 'abc' }).page, 1);
  });
  it('pagination block', () => {
    assert.deepEqual(paginationOf(45, 2, 20), { page: 2, pageSize: 20, total: 45, totalPages: 3 });
    assert.equal(paginationOf(0, 1, 20).totalPages, 1);
  });
});

describe('list filter', () => {
  it('is always scoped to the owner and kind', () => {
    const f = buildListFilter(tenant);
    assert.equal(f.company_id, tenant.company_id);
    assert.equal(f.user_id, tenant.user_id);
    assert.equal(f.kind, 'flow_recipe');
    assert.equal(buildListFilter(tenant, { kind: 'all' }).kind, undefined);
  });
  it('status filters', () => {
    assert.equal(buildListFilter(tenant, { status: 'active' }).active, true);
    assert.equal(buildListFilter(tenant, { status: 'paused' }).active, false);
    const failing = buildListFilter(tenant, { status: 'failing' });
    assert.equal(failing.active, true);
    assert.equal(failing.$and.length, 1);
    const attention = buildListFilter(tenant, { status: 'needs_attention' });
    assert.equal(attention.$and[0].$or.length, 3);
    assert.equal(buildListFilter(tenant, { status: 'all' }).$and, undefined);
  });
  it('search is escaped so it cannot become a regex', () => {
    const f = buildListFilter(tenant, { q: 'a.*(b)' });
    const rx = f.$and[0].$or[0].name.$regex;
    assert.equal(rx, 'a\\.\\*\\(b\\)');
    assert.equal(new RegExp(rx).test('xx a.*(b) yy'), true);
    assert.equal(new RegExp(rx).test('aXXXb'), false);
  });
  it('ignores blank search and caps its length', () => {
    assert.equal(buildListFilter(tenant, { q: '   ' }).$and, undefined);
    assert.equal(buildListFilter(tenant, { q: 'x'.repeat(500) }).$and[0].$or[0].name.$regex.length, 100);
  });
});

describe('sort', () => {
  it('falls back to next_run and picks sensible directions', () => {
    assert.equal(buildSort('nope').direction, 1);
    assert.equal(buildSort('last_run').direction, -1);
    assert.equal(buildSort('name').direction, 1);
    assert.equal(buildSort('updated').direction, -1);
    assert.equal(buildSort('name', 'desc').direction, -1);
  });
  it('puts schedules with no date last in either direction', () => {
    const asc = buildSort('next_run', 'asc');
    const desc = buildSort('next_run', 'desc');
    assert.equal(asc.expr.$ifNull[1].getUTCFullYear(), 9999);
    assert.equal(desc.expr.$ifNull[1].getTime(), 0);
  });
});

describe('route order and cadence preview', () => {
  const paths = router.stack.filter((l) => l.route).map((l) => l.route.path);
  it('static schedule paths are registered before /schedules/:id', () => {
    const idIdx = paths.indexOf('/schedules/:id');
    for (const p of ['/schedules/summary', '/schedules/runs', '/schedules/preview-cadence']) {
      assert.ok(paths.indexOf(p) >= 0 && paths.indexOf(p) < idIdx, `${p} must come before /schedules/:id`);
    }
    assert.ok(paths.includes('/schedules/:id/runs'));
  });
  it('exposes create and edit routes for the schedules UI', () => {
    const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods)[0]} ${l.route.path}`);
    assert.ok(routes.includes('post /schedules'));
    assert.ok(routes.includes('patch /schedules/:id'));
  });

  const now = new Date('2026-12-04T20:00:00Z');
  const preview = (body) => previewCadence(body, { jitterMaxSeconds: 900, now });

  it('previews a cron with a summary and five run times', () => {
    const res = preview({ cron_expression: '0 9 * * 1-5', timezone: 'America/New_York' });
    assert.equal(res.valid, true);
    assert.equal(res.summary, 'Weekdays at 9:00 AM America/New_York');
    assert.equal(res.nextRuns.length, 5);
    assert.equal(res.nextRuns[0], '2026-12-07T14:00:00.000Z');
    assert.equal(res.jitterMaxMinutes, 15);
  });
  it('explains an invalid cron instead of failing', () => {
    const res = preview({ cron_expression: '* * * * *', timezone: 'UTC' });
    assert.equal(res.valid, false);
    assert.match(res.error, /more often than every 15 minutes/);
    assert.deepEqual(res.nextRuns, []);
  });
  it('previews one-time and manual, rejects a past date and unsupported types', () => {
    const once = preview({ fire_at: '2026-12-10T15:00:00Z', timezone: 'America/New_York' });
    assert.equal(once.valid, true);
    assert.deepEqual(once.nextRuns, ['2026-12-10T15:00:00.000Z']);
    assert.equal(preview({ cadence_type: 'manual' }).valid, true);
    assert.equal(preview({ fire_at: '2020-01-01T00:00:00Z' }).valid, false);
    assert.match(preview({ cadence_type: 'hourly' }).error, /Preview supports/);
  });
});
