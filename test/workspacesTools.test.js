import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';
process.env.WORKSPACES_API_URL ||= 'http://workspaces.test';

await import('../src/mcp/tools/index.js');
const { executeMcpTool, getToolRegistrySnapshot } = await import('../src/mcp/server.js');
const { config } = await import('../src/config/index.js');
const { setWorkspacesHttpClient } = await import('../src/mcp/tools/workspaces.js');
const { runWithRequestContext } = await import('../src/request/requestContext.js');
const { getToolIndex } = await import('../src/mcp/toolIndex.js');

config.workspaces.baseUrl = 'http://workspaces.test';

const EXPECTED = [
  'workspaces_search',
  'workspaces_get_page',
  'workspaces_create_page',
  'workspaces_write_page',
  'workspaces_list_templates',
  'workspaces_create_database',
  'workspaces_get_database',
  'workspaces_query_rows',
  'workspaces_create_row',
  'workspaces_update_row',
  'workspaces_share',
  'workspaces_trash',
];

let calls = [];
let respond = async () => ({ data: { ok: true } });

const stubHttp = async (opts) => {
  calls.push(opts);
  return respond(opts);
};

const run = (name, input) =>
  runWithRequestContext(
    { companyId: '42', userId: '7', apiToken: 'user-jwt', userToken: 'user-jwt' },
    () => executeMcpTool(name, input),
  );

describe('workspaces tools', () => {
  beforeEach(() => {
    calls = [];
    respond = async () => ({ data: { ok: true } });
    setWorkspacesHttpClient(stubHttp);
    config.workspaces.baseUrl = 'http://workspaces.test';
  });

  afterEach(() => {
    setWorkspacesHttpClient(null);
  });

  it('registers all twelve tools', () => {
    const names = getToolRegistrySnapshot()
      .map((t) => t.name)
      .filter((n) => n.startsWith('workspaces_'))
      .sort();
    assert.deepEqual(names, [...EXPECTED].sort());
  });

  it('no tool is named like delete or purge', () => {
    for (const t of getToolRegistrySnapshot().filter((x) => x.name.startsWith('workspaces_'))) {
      assert.doesNotMatch(t.name, /delete|purge/i);
    }
  });

  it('descriptions all mention the WorxStream modules', () => {
    for (const name of EXPECTED) {
      const tool = getToolRegistrySnapshot().find((t) => t.name === name);
      assert.ok(tool, name);
      assert.match(tool.description, /^Workspaces \(notes, wiki pages and custom trackers\):/);
      assert.match(tool.description, /tasks, projects, deals and stock/i);
      assert.match(tool.description, /WorxStream/i);
    }
  });

  it('tools land in the workspaces domain', () => {
    const bucket = (getToolIndex({ maxAgeMs: 0 }).byDomain.workspaces || []).map((t) => t.name).sort();
    assert.deepEqual(bucket, [...EXPECTED].sort());
  });

  it('workspaces_get_page calls GET /api/workspaces/items/:id/markdown with bearer and company headers', async () => {
    respond = async () => ({ data: { markdown: '# Hi', revision: 1 } });
    await run('workspaces_get_page', { id: 'page-1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, 'http://workspaces.test/api/workspaces/items/page-1/markdown');
    assert.equal(calls[0].headers.Authorization, 'Bearer user-jwt');
    assert.equal(calls[0].headers['X-Company-Id'], '42');
    assert.equal(calls[0].timeout, 30_000);
  });

  it('workspaces_create_row posts values to /api/workspaces/databases/:id/rows', async () => {
    respond = async () => ({ data: { id: 'row-9', title: 'Alpha' } });
    await run('workspaces_create_row', {
      databaseId: 'db-1',
      title: 'Alpha',
      values: { status: 'open' },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://workspaces.test/api/workspaces/databases/db-1/rows');
    assert.deepEqual(calls[0].data, { title: 'Alpha', values: { status: 'open' } });
  });

  it('workspaces_trash calls the trash endpoint, not DELETE', async () => {
    respond = async () => ({ data: { trashed: true } });
    await run('workspaces_trash', { id: 'item-3' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, 'http://workspaces.test/api/workspaces/items/item-3/trash');
    assert.notEqual(calls[0].method, 'DELETE');
  });

  it('read tools declare safety read', () => {
    for (const name of [
      'workspaces_search',
      'workspaces_get_page',
      'workspaces_list_templates',
      'workspaces_get_database',
      'workspaces_query_rows',
    ]) {
      const tool = getToolRegistrySnapshot().find((t) => t.name === name);
      assert.equal(tool.capabilities.safety, 'read', name);
    }
  });
});
