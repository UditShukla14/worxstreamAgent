import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

await import('../../src/mcp/tools/index.js');
const { executeMcpTool, getToolRegistrySnapshot } = await import('../../src/mcp/server.js');
const { httpClient } = await import('../../src/services/httpClient.js');
const { runWithRequestContext } = await import('../../src/request/requestContext.js');
const { isWriteTool } = await import('../../src/nova/agents/pendingConfirm.js');

let calls = [];
let respond = () => ({ success: true });
httpClient.request = async (request) => {
  calls.push(request);
  return { data: respond(request) };
};

const run = (name, input) =>
  runWithRequestContext(
    { companyId: '7', userId: '9', apiToken: 'user-jwt', userToken: 'user-jwt' },
    () => executeMcpTool(name, input),
  );

const WRITES = [
  'create_project', 'update_project',
  'create_customer', 'update_customer',
  'create_contact', 'update_contact',
  'create_task', 'update_task',
  'create_subtask', 'update_subtask',
  'create_deal', 'update_deal', 'change_deal_stage',
  'create_job', 'update_job',
  'create_pipeline', 'update_pipeline', 'create_pipeline_stage', 'update_pipeline_stage',
  'save_goal',
  'create_product', 'update_product',
];

describe('record create/update tools', () => {
  beforeEach(() => {
    calls = [];
    respond = () => ({ success: true });
  });

  it('are all registered and treated as writes by the confirm gate', () => {
    const registered = new Set(getToolRegistrySnapshot().map((t) => t.name));
    for (const name of WRITES) {
      assert.ok(registered.has(name), `${name} is registered`);
      assert.equal(isWriteTool(name), true, `${name} is a write`);
    }
  });

  it('changes only the fields passed, as the signed-in user', async () => {
    await run('update_task', { id: 5, status: '3', title: 'New' });
    assert.deepEqual(calls.map((c) => c.url), Array(2).fill('/transaction/task/quick-update-task'));
    assert.deepEqual(
      calls.map((c) => c.data).sort((a, b) => a.db_attribute.localeCompare(b.db_attribute)),
      [
        { company_id: '7', user_id: '9', id: 5, db_attribute: 'status', value: '3' },
        { company_id: '7', user_id: '9', id: 5, db_attribute: 'title', value: 'New' },
      ],
    );
  });

  it('reports a field the backend rejects', async () => {
    respond = () => ({ success: false, message: 'No permission' });
    const result = await run('update_deal', { id: 1, title: 'x' });
    assert.match(JSON.stringify(result), /No permission/);
  });

  it('keeps unchanged subtask fields when updating one', async () => {
    respond = (request) =>
      request.method === 'get'
        ? { success: true, data: { subTasks: [{ id: 11, title: 'Keep me', status: 1, assignTo: { id: 4 }, endDate: '2026-12-31T00:00:00Z', isActive: true }] } }
        : { success: true };
    await run('update_subtask', { id: 11, task_id: 2, status: '3' });
    const put = calls.find((c) => c.method === 'put');
    assert.equal(put.data.title, 'Keep me');
    assert.equal(put.data.status, '3');
    assert.equal(put.data.assign_to, 4);
    assert.equal(put.data.end_date, '2026-12-31');
  });

  it('keeps unchanged stage fields when updating one', async () => {
    respond = (request) =>
      request.method === 'get'
        ? { success: true, data: [{ id: 6, name: 'Call', winProbability: '10', sortOrder: 2, isActive: 1 }] }
        : { success: true };
    await run('update_pipeline_stage', { id: 6, pipeline_id: 2, name: 'Called' });
    const put = calls.find((c) => c.method === 'put');
    assert.deepEqual(put.data, {
      company_id: '7', user_id: '9', id: 6, pipeline_id: 2,
      name: 'Called', color: null, win_probability: 10, sort_order: 2, is_active: true,
    });
  });

  it('does not write when the record cannot be read first', async () => {
    respond = () => ({ success: true, data: [] });
    await run('update_pipeline_stage', { id: 99, pipeline_id: 2, name: 'x' });
    assert.equal(calls.filter((c) => c.method !== 'get').length, 0);
  });

  it('sends goals with the field names the backend uses', async () => {
    await run('save_goal', {
      name: 'Q1', description: 'd', employee_id: 3, sales_goal_amount: 100, customer_goal_count: 2,
      start_date: '2027-01-01', end_date: '2027-03-31',
    });
    assert.equal(calls[0].url, '/report/goal/save');
    assert.equal(calls[0].data.employee_id, 3);
    assert.equal(calls[0].data.sales_goal_amount, 100);
  });
});
