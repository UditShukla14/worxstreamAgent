import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A stand-in for the Claude API: the first reply asks for two writes that need approval.
const TWO_WRITES = [
  { type: 'tool_use', id: 't1', name: 'delete_project', input: { project_id: '1', title: 'One' } },
  { type: 'tool_use', id: 't2', name: 'delete_project', input: { project_id: '2', title: 'Two' } },
];
const seen = [];
// A queued reply is used once; after it the model just answers.
let reply = null;
const api = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    seen.push(JSON.parse(body));
    res.setHeader('content-type', 'application/json');
    const asksTools = !JSON.stringify(JSON.parse(body).messages).includes('tool_result');
    const content = asksTools ? reply || TWO_WRITES : [{ type: 'text', text: 'Done.' }];
    res.end(JSON.stringify({
      id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
      stop_reason: asksTools ? 'tool_use' : 'end_turn',
      content,
      usage: { input_tokens: 10, output_tokens: 10 },
    }));
  });
});
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${api.address().port}`;
process.env.ANTHROPIC_API_KEY = 'test-key';
process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

// No database in this test: fail usage records at once instead of waiting for a connection.
const { default: mongoose } = await import('mongoose');
mongoose.set('bufferCommands', false);

await import('../../src/mcp/tools/index.js');
const { httpClient } = await import('../../src/services/httpClient.js');
const { runWithRequestContext } = await import('../../src/request/requestContext.js');
const { initializeAgentInstances, getAgentInstance } = await import('../../src/nova/agents/router.js');
const { runConfirmAction } = await import('../../src/nova/agents/coworkerPipeline.js');
const { getPendingConfirm, storePendingConfirm } = await import('../../src/nova/agents/pendingConfirm.js');

const writes = [];
httpClient.request = async (request) => {
  writes.push(request.data);
  return { data: { success: true } };
};

const ref = { company_id: '7', user_id: '9', conversation_id: 'approve-all-test' };

describe('approve all', () => {
  after(() => api.close());

  it('runs an everyday create at once, even in a chat with files', async () => {
    await initializeAgentInstances();
    reply = [{ type: 'tool_use', id: 't0', name: 'create_task', input: { title: 'Now' } }];
    await runWithRequestContext({ companyId: '7', userId: '9', apiToken: 'user-jwt', userToken: 'user-jwt' }, async () => {
      const events = [];
      const result = await getAgentInstance('nova').runWithEvents(
        'Create this task',
        { _planRef: { ...ref, conversation_id: 'no-approval-test' }, _conversationHasFiles: true },
        (event) => events.push(event),
      );
      assert.notEqual(result.needsConfirmation, true);
      assert.deepEqual(writes.map((w) => w.title), ['Now']);
      assert.equal(events.some((e) => e.type === 'confirmation_required'), false);
    });
    writes.length = 0;
    seen.length = 0;
  });

  it('holds every write from one reply, then runs them all on one approval', async () => {
    reply = null;
    await runWithRequestContext({ companyId: '7', userId: '9', apiToken: 'user-jwt', userToken: 'user-jwt' }, async () => {
      const events = [];
      const result = await getAgentInstance('nova').runWithEvents(
        'Create these two tasks',
        {
          _planRef: ref,
          _conversationHasFiles: true,
          _attachmentBlocks: [{ type: 'text', text: '<attached_file name="t.txt">\nOne\nTwo\n</attached_file>' }],
        },
        (event) => events.push(event),
      );

      assert.equal(result.needsConfirmation, true);
      assert.equal(writes.length, 0, 'nothing is written before approval');
      assert.match(JSON.stringify(seen[0].messages.at(-1).content), /attached_file/);
      const asked = events.find((e) => e.type === 'confirmation_required');
      assert.deepEqual(asked.actions.map((a) => a.input.title), ['One', 'Two']);
      assert.equal((await getPendingConfirm(ref)).actions.length, 2);

      const outcome = await runConfirmAction({ ...ref, confirmationId: result.confirmationId, approved: true });
      assert.equal(outcome.success, true);
      assert.equal(outcome.results.length, 2);
      assert.equal(writes.length, 2);
    });
  });

  it('reports an approved create the backend rejected with 200 as failed', async () => {
    const api = httpClient.request;
    httpClient.request = async () => ({ data: { success: false, message: 'Customer is inactive' } });
    const rejected = { ...ref, conversation_id: 'rejected-create' };
    try {
      await runWithRequestContext({ companyId: '7', userId: '9', apiToken: 'user-jwt', userToken: 'user-jwt' }, async () => {
        const input = { customer_id: 5, items: [{ title: 'x', qty: 1, sales_price: 2 }] };
        const confirmationId = await storePendingConfirm(rejected, { tool: 'create_estimate', input, agentKey: 'nova' });
        const outcome = await runConfirmAction({ ...rejected, confirmationId, approved: true });
        assert.deepEqual([outcome.success, outcome.error], [false, 'Customer is inactive']);
        assert.deepEqual([outcome.results[0].success, outcome.results[0].result.error], [false, 'Customer is inactive']);
        assert.equal(outcome.result.success, false);
      });
    } finally {
      httpClient.request = api;
    }
  });
});
