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
  'workspaces_import_rows',
  'workspaces_compare_databases',
  'workspaces_save_comparison',
  'workspaces_add_columns',
  'workspaces_update_column',
  'workspaces_create_view',
  'workspaces_update_view',
  'workspaces_share',
];

let calls = [];
let respond = async () => ({ data: { ok: true } });

const stubHttp = async (opts) => {
  calls.push(opts);
  return respond(opts);
};

// Successful results come back wrapped as { success, data }; unwrap them, keep failures as they are.
const run = async (name, input) => {
  const r = await runWithRequestContext(
    { companyId: '42', userId: '7', apiToken: 'user-jwt', userToken: 'user-jwt' },
    () => executeMcpTool(name, input),
  );
  return r.success === true && 'data' in r ? r.data : r;
};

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

  it('registers all eighteen tools (no trash tool)', () => {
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

  it('Nova has no trash or delete tool: it is not registered and the call fails without a request', async () => {
    const names = getToolRegistrySnapshot().map((t) => t.name).filter((n) => n.startsWith('workspaces_'));
    assert.ok(!names.some((n) => /trash|delete|remove/.test(n)), names.join(','));
    const r = await run('workspaces_trash', { id: 'item-3' });
    assert.equal(r.success, false);
    assert.equal(calls.length, 0);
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

  describe('approval and parallel classification', () => {
    const WRITES = ['workspaces_create_page', 'workspaces_write_page', 'workspaces_create_database', 'workspaces_create_row', 'workspaces_update_row', 'workspaces_import_rows', 'workspaces_add_columns', 'workspaces_update_column', 'workspaces_create_view', 'workspaces_update_view', 'workspaces_share', 'workspaces_save_comparison'];
    const READS = ['workspaces_search', 'workspaces_get_page', 'workspaces_list_templates', 'workspaces_get_database', 'workspaces_query_rows', 'workspaces_compare_databases'];

    it('every one of the 18 tools is classified, and only workspaces_share is held', async () => {
      const { isWriteTool, NO_APPROVAL_TOOLS } = await import('../src/nova/agents/pendingConfirm.js');
      assert.equal(WRITES.length + READS.length, EXPECTED.length);
      for (const n of WRITES) assert.equal(isWriteTool(n), true, n);
      for (const n of READS) assert.equal(isWriteTool(n), false, n);
      const held = WRITES.filter((n) => !NO_APPROVAL_TOOLS.has(n)).sort();
      assert.deepEqual(held, ['workspaces_share']);
    });

    it('writes are never run in parallel, reads are', async () => {
      const { isParallelSafeTool } = await import('../src/nova/agents/BaseAgent.js');
      for (const n of WRITES) assert.equal(isParallelSafeTool(n), false, n);
      for (const n of READS) assert.equal(isParallelSafeTool(n), true, n);
    });
  });

  describe('workspaces_write_page', () => {
    it('replace without a revision makes no request and says why', async () => {
      const r = await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace' });
      assert.equal(calls.length, 0);
      assert.equal(r.code, 'REVISION_REQUIRED');
    });

    it('replace sends the given revision and never an automatic force', async () => {
      await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace', revision: 4 });
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].data, { markdown: 'x', mode: 'replace', revision: 4 });
    });

    it('force is not an option: a force argument is not sent', async () => {
      await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace', revision: 4, force: true });
      assert.ok(!('force' in (calls[0]?.data ?? {})));
    });

    it('append sends no revision or force', async () => {
      await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'append' });
      assert.deepEqual(calls[0].data, { markdown: 'x', mode: 'append' });
    });

    it('maps WOULD_DROP_FILES and a revision conflict to clear messages', async () => {
      const fail = (status, code) => async () => { const e = new Error('boom'); e.response = { status, data: { error: { code, message: 'server text' } } }; throw e; };
      respond = fail(409, 'WOULD_DROP_FILES');
      let r = await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace', revision: 1 });
      assert.equal(r.code, 'WOULD_DROP_FILES');
      assert.match(r.message, /append/i);
      respond = fail(409, 'REVISION_CONFLICT');
      r = await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace', revision: 1 });
      assert.equal(r.code, 'REVISION_CONFLICT');
      assert.match(r.message, /re-read/i);
    });
  });

  describe('workspaces_get_page', () => {
    it('returns the revision and truncates long pages with a note', async () => {
      respond = async () => ({ data: { markdown: 'a'.repeat(25_000), revision: 7 } });
      const r = await run('workspaces_get_page', { id: 'p' });
      assert.equal(r.revision, 7);
      assert.equal(r.markdown.length, 20_000);
      assert.equal(r.truncated, true);
      assert.match(r.note, /offset 20000/);
      const next = await run('workspaces_get_page', { id: 'p', offset: 20_000 });
      assert.equal(next.markdown.length, 5_000);
      assert.equal(next.truncated, false);
    });
  });

  describe('workspaces_query_rows and search', () => {
    it('caps rows at 100 by default and passes the server truncated flag', async () => {
      respond = async () => ({ data: { rows: Array.from({ length: 150 }, (_, i) => ({ id: `r${i}` })), truncated: true, ignored: [] } });
      const r = await run('workspaces_query_rows', { databaseId: 'db' });
      assert.equal(r.rows.length, 100);
      assert.equal(r.total, 150);
      assert.match(r.note, /50 more rows/);
      assert.equal(r.serverTruncated, true);
      const page2 = await run('workspaces_query_rows', { databaseId: 'db', offset: 100, limit: 100 });
      assert.equal(page2.rows.length, 50);
    });

    it('passes X-Search-Partial through', async () => {
      respond = async () => ({ data: [{ id: 'a' }], headers: { 'x-search-partial': '1' } });
      const r = await run('workspaces_search', { query: 'x' });
      assert.equal(r.partial, true);
      assert.match(r.note, /partial/i);
      respond = async () => ({ data: [], headers: {} });
      assert.equal((await run('workspaces_search', { query: 'x' })).partial, false);
    });
  });

  describe('workspaces_search plural match', () => {
    it('also searches the singular form and merges by id', async () => {
      respond = async (opts) => ({
        data: { results: opts.params.q === 'Fundraising Campaign'
          ? [{ id: 'db', title: 'Fundraising Campaign' }, { id: 'pg', title: 'Fundraising Campaigns' }]
          : [{ id: 'pg', title: 'Fundraising Campaigns' }] },
        headers: {},
      });
      const r = await run('workspaces_search', { query: 'Fundraising Campaigns' });
      assert.deepEqual(calls.map((c) => c.params.q), ['Fundraising Campaigns', 'Fundraising Campaign']);
      assert.deepEqual(r.results.results.map((x) => x.id), ['pg', 'db']);
    });

    it('makes one call when the text has no plural end', async () => {
      respond = async () => ({ data: { results: [] }, headers: {} });
      await run('workspaces_search', { query: 'Fundraising Campaign' });
      assert.equal(calls.length, 1);
    });
  });

  describe('workspaces_create_database', () => {
    it('sample rows default off and can be turned on', async () => {
      respond = async () => ({ data: { id: 'd1' } });
      await run('workspaces_create_database', { templateId: 'projects' });
      assert.equal(calls[0].data.withSampleRows, false);
      await run('workspaces_create_database', { templateId: 'projects', withSampleRows: true });
      assert.equal(calls[1].data.withSampleRows, true);
    });

    it('adds columns through the schema endpoint with the current revision, keeping existing columns', async () => {
      respond = async (o) => {
        if (o.method === 'POST') return { data: { id: 'd1', title: 'T' } };
        if (o.method === 'GET') return { data: { id: 'd1', revision: 3, schema: { columns: [{ id: 'name', name: 'Name', type: 'text' }] } } };
        return { data: { id: 'd1', revision: 4 } };
      };
      await run('workspaces_create_database', {
        title: 'T',
        columns: [{ name: 'Due date', type: 'date' }, { name: 'Stage', type: 'select', options: ['Open', { label: 'Done', color: 'green' }] }],
      });
      const patch = calls.find((c) => c.method === 'PATCH');
      assert.equal(patch.url, 'http://workspaces.test/api/workspaces/databases/d1/schema');
      assert.equal(patch.data.revision, 3);
      assert.deepEqual(patch.data.columns.map((c) => c.id), ['name', 'due_date', 'stage']);
      assert.deepEqual(patch.data.columns[2].options, [{ id: 'open', label: 'Open', color: 'gray' }, { id: 'done', label: 'Done', color: 'green' }]);
    });

    it('rejects bad column specs before creating anything', async () => {
      for (const columns of [[{ name: 'X', type: 'nope' }], [{ name: '' }], [{ name: 'a' }, { name: 'a' }], [{ name: 'Name' }]]) {
        calls = [];
        const r = await run('workspaces_create_database', { title: 'T', columns });
        assert.equal(r.success, false);
        assert.equal(calls.length, 0);
      }
    });
  });

  describe('columns and views of an existing database', () => {
    const DB = () => ({
      id: 'd1', kind: 'database', revision: 5,
      schema: {
        columns: [
          { id: 'name', name: 'Name', type: 'text' },
          { id: 'row_type', name: 'Row Type', type: 'select', options: [{ id: 'product', label: 'Product', color: 'blue' }] },
        ],
        views: [{ id: 'v1', name: 'All', type: 'table', filters: [], sorts: [], hiddenColumns: [] }],
      },
    });
    beforeEach(() => { respond = async (o) => (o.method === 'GET' ? { data: DB() } : { data: { id: 'd1', revision: 6 } }); });
    const patch = () => calls.find((c) => c.method === 'PATCH');

    it('add_columns keeps the existing columns and sends the revision', async () => {
      await run('workspaces_add_columns', { databaseId: 'd1', columns: [{ name: 'Price', type: 'number' }] });
      assert.equal(patch().url, 'http://workspaces.test/api/workspaces/databases/d1/schema');
      assert.equal(patch().data.revision, 5);
      assert.deepEqual(patch().data.columns.map((c) => c.id), ['name', 'row_type', 'price']);
      assert.equal(patch().data.views, undefined);
    });

    it('add_columns refuses a name that exists', async () => {
      const r = await run('workspaces_add_columns', { databaseId: 'd1', columns: [{ name: 'row type' }] });
      assert.equal(r.success, false);
      assert.equal(patch(), undefined);
    });

    it('update_column renames and adds options, keeping option ids', async () => {
      await run('workspaces_update_column', { databaseId: 'd1', column: 'Row Type', name: 'Kind', addOptions: ['Option Config', 'Product'] });
      const col = patch().data.columns[1];
      assert.equal(col.name, 'Kind');
      assert.deepEqual(col.options.map((o) => o.id), ['product', 'option_config']);
    });

    it('update_column holds a type change until confirmed', async () => {
      const r = await run('workspaces_update_column', { databaseId: 'd1', column: 'row_type', type: 'text' });
      assert.equal(r.code, 'CONFIRM_TYPE_CHANGE');
      assert.equal(patch(), undefined);
      await run('workspaces_update_column', { databaseId: 'd1', column: 'row_type', type: 'text', confirmTypeChange: true });
      assert.equal(patch().data.columns[1].type, 'text');
    });

    it('create_view turns an option label into its id and appends the view', async () => {
      await run('workspaces_create_view', { databaseId: 'd1', name: 'Products', filters: [{ column: 'Row Type', op: 'is', value: 'product' }] });
      const { views, columns } = patch().data;
      assert.equal(columns, undefined);
      assert.equal(views.length, 2);
      assert.equal(views[1].name, 'Products');
      assert.equal(views[1].type, 'table');
      assert.deepEqual(views[1].filters, [{ columnId: 'row_type', op: 'is', value: 'product' }]);
    });

    it('create_view rejects an unknown option or column', async () => {
      for (const filters of [[{ column: 'Row Type', op: 'is', value: 'Nope' }], [{ column: 'Nope', op: 'is_empty' }]]) {
        calls = [];
        const r = await run('workspaces_create_view', { databaseId: 'd1', name: 'X', filters });
        assert.equal(r.success, false);
        assert.equal(patch(), undefined);
      }
    });

    it('update_view changes only the fields that are sent', async () => {
      await run('workspaces_update_view', { databaseId: 'd1', view: 'all', name: 'Everything', sorts: [{ column: 'Name', dir: 'desc' }] });
      const v = patch().data.views[0];
      assert.equal(v.id, 'v1');
      assert.equal(v.name, 'Everything');
      assert.deepEqual(v.sorts, [{ columnId: 'name', dir: 'desc' }]);
    });
  });

  describe('workspaces_create_page', () => {
    it('writes the body without force, and trashes the page when the body fails', async () => {
      respond = async (o) => (o.method === 'PUT' ? Promise.reject(new Error('nope')) : { data: { id: 'p9', revision: 0 } });
      const r = await run('workspaces_create_page', { title: 'T', markdown: '# x' });
      assert.equal(r.success, false);
      assert.match(r.error, /trash/i);
      const put = calls.find((c) => c.method === 'PUT');
      assert.deepEqual(put.data, { markdown: '# x', mode: 'replace', revision: 0 });
      assert.ok(calls.some((c) => c.url.endsWith('/items/p9/trash')));
    });
  });

  describe('share, update_row, trash and errors', () => {
    it('share does not stop inheriting unless asked', async () => {
      respond = async () => ({ data: { access: { inherit: true, people: [], general: 'invited', generalRole: 'view' } } });
      const r = await run('workspaces_share', { id: 'p', userId: 5, role: 'view' });
      assert.equal(r.code, 'INHERITING');
      assert.equal(calls.length, 1);
      calls = [];
      respond = async (o) => (o.method === 'GET'
        ? { data: { access: { inherit: true, people: [], general: 'invited', generalRole: 'view' } } }
        : { data: { access: { inherit: false, people: [{ userId: 1, role: 'full' }], general: 'invited', generalRole: 'view' } } });
      await run('workspaces_share', { id: 'p', userId: 5, role: 'view', stopInheriting: true });
      assert.deepEqual(calls[1].data, { inherit: false });
      assert.deepEqual(calls[2].data.people, [{ userId: 1, role: 'full' }, { userId: 5, role: 'view' }]);
    });

    it('update_row reads the revision first and patches with it', async () => {
      respond = async (o) => (o.method === 'GET' ? { data: { revision: 6 } } : { data: { ok: true } });
      await run('workspaces_update_row', { rowId: 'r1', title: 'New' });
      assert.equal(calls[1].method, 'PATCH');
      assert.deepEqual(calls[1].data, { revision: 6, title: 'New' });
    });

    it('server errors carry status and code; network errors hide the host', async () => {
      respond = async () => { const e = new Error('x'); e.response = { status: 403, data: { error: { code: 'FORBIDDEN', message: 'No.' } } }; throw e; };
      let r = await run('workspaces_get_database', { id: 'd' });
      assert.match(r.error, /No\. \(HTTP 403, FORBIDDEN\)/);
      respond = async () => { const e = new Error('connect ECONNREFUSED 10.0.0.5:8080'); e.code = 'ECONNREFUSED'; throw e; };
      r = await run('workspaces_get_database', { id: 'd' });
      assert.doesNotMatch(r.error, /10\.0\.0\.5|8080/);
      assert.match(r.error, /not reachable/);
      respond = async () => { const e = new Error('timeout of 30000ms exceeded'); e.code = 'ECONNABORTED'; throw e; };
      r = await run('workspaces_get_database', { id: 'd' });
      assert.match(r.error, /in time/);
    });

    it('a missing company is reported without a request', async () => {
      const noCompany = await runWithRequestContext({ apiToken: 'user-jwt', userToken: 'user-jwt' }, () => executeMcpTool('workspaces_get_database', { id: 'd' }));
      assert.equal(noCompany.success, false);
      assert.match(noCompany.error, /company/i);
      assert.equal(calls.length, 0);
    });
  });

  describe('untrusted Workspaces reads', () => {
    it('after a Workspaces read, only share is held; content edits run at once', async () => {
      const { writeNeedsApproval } = await import('../src/nova/agents/pendingConfirm.js');
      const held = ['workspaces_share'];
      for (const n of held) {
        assert.equal(writeNeedsApproval({ toolName: n, blockId: 'b', context: {}, untrustedRead: true }), true, n);
        assert.equal(writeNeedsApproval({ toolName: n, blockId: 'b', context: {} }), false, `${n} without a read`);
      }
      for (const n of ['workspaces_create_page', 'workspaces_write_page', 'workspaces_create_database', 'workspaces_create_row', 'workspaces_update_row', 'workspaces_import_rows']) {
        assert.equal(writeNeedsApproval({ toolName: n, blockId: 'b', context: {}, untrustedRead: true }), false, n);
      }
      // already approved in this conversation: not held again
      assert.equal(writeNeedsApproval({ toolName: 'workspaces_share', blockId: 'b', context: { _approvedConfirmations: ['b'] }, untrustedRead: true }), false);
      // also with the env write gate, files and web search: content edits are never held
      for (const ctx of [{ _conversationHasFiles: true }]) {
        assert.equal(writeNeedsApproval({ toolName: 'workspaces_write_page', blockId: 'b', context: ctx, searched: true, untrustedRead: true }), false);
        assert.equal(writeNeedsApproval({ toolName: 'workspaces_share', blockId: 'b', context: ctx }), true);
      }
      // other apps keep their gate
      assert.equal(writeNeedsApproval({ toolName: 'delete_invoice', blockId: 'b', context: {}, untrustedRead: true }), true);
    });

    it('only workspaces reads count as untrusted reads; other tools behave as before', async () => {
      const { isWorkspacesReadTool, writeNeedsApproval } = await import('../src/nova/agents/pendingConfirm.js');
      for (const n of ['workspaces_get_page', 'workspaces_search', 'workspaces_query_rows', 'workspaces_get_database', 'workspaces_list_templates']) assert.equal(isWorkspacesReadTool(n), true, n);
      for (const n of ['workspaces_trash', 'list_invoices', 'get_customer', 'delete_invoice']) assert.equal(isWorkspacesReadTool(n), false, n);
      assert.equal(writeNeedsApproval({ toolName: 'delete_invoice', blockId: 'b', context: {} }), false);
      assert.equal(writeNeedsApproval({ toolName: 'delete_invoice', blockId: 'b', context: {}, searched: true }), true);
      assert.equal(writeNeedsApproval({ toolName: 'update_customer', blockId: 'b', context: {}, untrustedRead: true }), false);
    });
  });

  describe('column options and write_page error codes', () => {
    it('option ids stay unique and within 40 characters; invalid options are rejected', async () => {
      const { normaliseColumns } = await import('../src/mcp/tools/workspaces.js');
      const [col] = normaliseColumns([{ name: 'S', type: 'select', options: ['a', 'a_2', 'a', 'a', 'x'.repeat(60), 'x'.repeat(60)] }]);
      const ids = col.options.map((o) => o.id);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(ids.every((i) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(i)), ids.join());
      assert.throws(() => normaliseColumns([{ name: 'S', type: 'select', options: ['y'.repeat(101)] }]), /100/);
      assert.throws(() => normaliseColumns([{ name: 'S', type: 'select', options: [{ label: 'ok', color: 'c'.repeat(21) }] }]), /20/);
      assert.throws(() => normaliseColumns([{ name: 'S', type: 'select', options: [{ id: 'bad id', label: 'ok' }] }]), /option id/);
    });

    it('a 409 with another code is not reported as a revision conflict', async () => {
      respond = async () => { const e = new Error('x'); e.response = { status: 409, data: { error: { code: 'NOT_TRASHED', message: 'Other' } } }; throw e; };
      const r = await run('workspaces_write_page', { id: 'p', markdown: 'x', mode: 'replace', revision: 1 });
      assert.equal(r.success, false);
      assert.match(r.error, /Other/);
    });
  });
});

describe('workspaces_import_rows', () => {
  beforeEach(() => {
    calls = [];
    setWorkspacesHttpClient(stubHttp);
    config.workspaces.baseUrl = 'http://workspaces.test';
  });
  afterEach(() => setWorkspacesHttpClient(null));

  const table = { file: 'f.xlsx', sheet: 'S', headers: ['SKU', 'Price'], rows: [['A1', 10], ['B2', '12.5']], truncated: false };
  const dbReply = { schema: { columns: [{ id: 'name', name: 'Name', type: 'text' }, { id: 'price', name: 'Price', type: 'number' }] } };

  it('uses the bulk route, and falls back to single rows when the server answers 404', async () => {
    const { attachmentTables } = await import('../src/nova/agents/attachments.js');
    for (const bulkWorks of [true, false]) {
      calls = [];
      respond = async (o) => {
        if (o.method === 'GET') return { data: dbReply };
        if (String(o.url).endsWith('/rows/bulk') && !bulkWorks) {
          const err = new Error('nf');
          err.response = { status: 404, data: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
          throw err;
        }
        return { data: { created: 2 } };
      };
      const r = await attachmentTables.run([table], () => run('workspaces_import_rows', {
        databaseId: 'd1', file: 'F.xlsx', columns: [{ header: 'SKU', columnId: 'name' }, { header: 'Price', columnId: 'price' }],
      }));
      assert.equal(r.imported, 2, `bulkWorks=${bulkWorks}`);
      const posts = calls.filter((c) => c.method === 'POST').map((c) => String(c.url).split('/rows')[1]);
      assert.deepEqual(posts, bulkWorks ? ['/bulk'] : ['/bulk', '', ''], `bulkWorks=${bulkWorks}`);
    }
  });

  it('tells the model when the file is not in this message', async () => {
    const r = await run('workspaces_import_rows', { databaseId: 'd1', file: 'gone.xlsx', columns: [{ header: 'a', columnId: 'name' }] });
    assert.equal(r.ok, false);
    assert.match(r.message, /attach it again/);
  });
});

describe('workspaces_compare_databases', () => {
  const colsA = [{ id: 'name', name: 'Name', type: 'text' }, { id: 'p', name: 'Price', type: 'number' }];
  const colsB = [{ id: 'name', name: 'Name', type: 'text' }, { id: 'price2', name: 'price', type: 'number' }];
  const mk = (id, title, columns, rows) => ({ item: { id, title, schema: { columns } }, rows });
  const dbs = {
    a: mk('a', 'Old list', colsA, [{ title: 'X1', values: { p: 100 } }, { title: 'X2', values: { p: 200 } }, { title: 'Gone', values: { p: 5 } }]),
    b: mk('b', 'New list', colsB, [{ title: 'x1', values: { price2: 110 } }, { title: 'X2', values: { price2: 200 } }, { title: 'New', values: { price2: 9 } }]),
  };
  const setup = () => {
    calls = [];
    setWorkspacesHttpClient(stubHttp);
    config.workspaces.baseUrl = 'http://workspaces.test';
    respond = async (o) => {
      const m = /\/(items|databases)\/([ab])(\/rows)?$/.exec(String(o.url));
      if (!m) throw new Error(`unexpected ${o.url}`);
      return { data: m[3] ? { rows: dbs[m[2]].rows } : dbs[m[2]].item };
    };
  };

  it('compares on the server, matches columns by name and reports progress', async () => {
    setup();
    const { toolProgress } = await import('../src/nova/agents/toolProgress.js');
    const seen = [];
    const r = await toolProgress.run((l) => seen.push(l), () => run('workspaces_compare_databases', { fromDatabaseId: 'a', toDatabaseId: 'b' }));
    assert.equal(r.ok, true);
    assert.equal(r.matchedRows, 2);
    assert.equal(r.rowsWithChanges, 1);
    assert.equal(r.complete, true);
    assert.deepEqual(r.onlyInFrom, ['Gone']);
    assert.deepEqual(r.onlyInTo, ['New']);
    assert.deepEqual(r.differences, [['X1', 'Price', 100, 110, 10]]);
    assert.equal(r.perColumn[0].averagePercent, 10);
    // 2 database reads + 2 row reads, nothing else: no paging through rows
    assert.equal(calls.length, 4);
    assert.ok(seen.some((l) => /Opening both/.test(l)) && seen.some((l) => /Read 3 rows of "Old list"/.test(l)) && seen.some((l) => /Compared:/.test(l)), seen.join(' | '));
  });

  it('says what is wrong instead of failing silently', async () => {
    setup();
    const r = await run('workspaces_compare_databases', { fromDatabaseId: 'a', toDatabaseId: 'b', key: 'Nope' });
    assert.equal(r.ok, false);
    assert.match(r.message, /not a column of "Old list"/);
  });

  it('is a read: it needs no approval after an untrusted read', async () => {
    const { isWriteTool, writeNeedsApproval } = await import('../src/nova/agents/pendingConfirm.js');
    assert.equal(isWriteTool('workspaces_compare_databases'), false);
    assert.equal(writeNeedsApproval({ toolName: 'workspaces_compare_databases', blockId: 'b', context: {}, untrustedRead: true }), false);
  });
});

describe('comparison over long databases', () => {
  const columns = [{ id: 'name', name: 'Name', type: 'text' }, { id: 'p', name: 'Price', type: 'number' }];
  const rows = (n, add) => Array.from({ length: n }, (_, i) => ({ title: `S${i}`, values: { p: i + add } }));
  let saved;
  const setup = ({ pages = true } = {}) => {
    calls = [];
    saved = [];
    setWorkspacesHttpClient(stubHttp);
    config.workspaces.baseUrl = 'http://workspaces.test';
    respond = async (o) => {
      const url = String(o.url);
      if (o.method === 'POST' && url.endsWith('/items')) return { data: { id: 'rep' } };
      if (url.endsWith('/items/rep')) return { data: { id: 'rep', revision: 0, schema: { columns: [columns[0]] } } };
      if (o.method === 'PATCH') return { data: {} };
      if (url.endsWith('/rep/rows/bulk')) {
        const body = typeof o.data === 'string' ? JSON.parse(o.data) : o.data;
        saved.push(...body.rows);
        return { data: { created: body.rows.length } };
      }
      const id = /(?:items|databases)\/([ab])(?:\/rows)?$/.exec(url)?.[1];
      if (!id) throw new Error(`unexpected ${o.method} ${url}`);
      if (url.includes('/items/')) return { data: { id, title: id, parentId: 'page1', schema: { columns } } };
      // 7000 rows, 5000 at a time, as the server answers
      const offset = pages ? Number(o.params?.offset ?? 0) : 0;
      const all = rows(7000, id === 'a' ? 0 : 1);
      return { data: { rows: all.slice(offset, offset + 5000), truncated: offset + 5000 < all.length, ...(offset ? { offset } : {}) } };
    };
  };
  const ids = { fromDatabaseId: 'a', toDatabaseId: 'b' };

  it('reads past 5000 rows and saves every difference', async () => {
    setup();
    const r = await run('workspaces_save_comparison', ids);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.matchedRows, 7000);
    assert.equal(r.saved, 7000);
    assert.equal(saved.length, 7000);
    assert.equal(r.warning, undefined);
    const item = calls.find((c) => c.method === 'POST' && String(c.url).endsWith('/items'));
    assert.match(JSON.stringify(item.data), /page1/);
  });

  it('gives examples, not thousands of rows, to the chat', async () => {
    setup();
    const r = await run('workspaces_compare_databases', ids);
    assert.equal(r.complete, false);
    assert.equal(r.differenceCount, 7000);
    assert.equal(r.differences.length, 25);
    assert.match(r.note, /workspaces_save_comparison/);
  });

  it('says so when the server cannot read past 5000 rows', async () => {
    setup({ pages: false });
    const r = await run('workspaces_compare_databases', ids);
    assert.equal(r.matchedRows, 5000);
    assert.match(r.warning, /must be updated/);
  });
});
