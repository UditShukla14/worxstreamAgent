/**
 * Draft preview: a create tool's input is sent to the chat while the model writes it.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import Anthropic from '@anthropic-ai/sdk';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';
// No database here: usage records fail at once instead of waiting for a connection.
mongoose.set('bufferCommands', false);

const { DRAFT_TOOLS, createDraftPreviewEmitter, createdRecord } = await import('../src/nova/agents/draftPreview.js');
await import('../src/mcp/tools/index.js');
const { getAnthropicTools, getAnthropicToolsForToolSearch, executeMcpTool } = await import('../src/mcp/server.js');
const { AGENT_DEFINITIONS } = await import('../src/nova/agents/agentDefinitions.js');
const { BaseAgent } = await import('../src/nova/agents/BaseAgent.js');
const { anthropicClient, createMessage, streamMessage, __setAnthropicClientForTests } = await import('../src/llm/anthropicClient.js');
const { httpClient } = await import('../src/services/httpClient.js');
const { runWithRequestContext } = await import('../src/request/requestContext.js');

const NAME_KEYS = {
  create_estimate: 'customer_name',
  create_invoice: 'customer_name',
  create_sales_order: 'customer_name',
  create_credit_memo: 'customer_name',
  create_purchase_order: 'vendor_name',
  create_bill: 'vendor_name',
};

const inTenant = (fn) => runWithRequestContext({ companyId: '1', userId: '2' }, fn);

// The Worxstream API, faked: keeps every request body it gets.
const sentToApi = [];
const request = httpClient.request;
before(() => {
  httpClient.request = async (config) => {
    sentToApi.push(config.data);
    return { data: { success: true, data: { id: 42, custom_number: 'E-7' } } };
  };
});
after(() => { httpClient.request = request; });

it('sends previews for create tools only, at most one per interval', () => {
  const events = []; let t = 1000;
  const emit = createDraftPreviewEmitter((e) => events.push(e), { minIntervalMs: 200, now: () => t });
  emit({ type: 'tool_use', id: '1', name: 'list_customers', input: {} });
  emit({ type: 'tool_use', id: '2', name: 'create_estimate', input: { customer_name: 'Acme' } });
  t += 50; emit({ type: 'tool_use', id: '2', name: 'create_estimate', input: { customer_name: 'Acme' } });
  t += 200; emit({ type: 'tool_use', id: '2', name: 'create_estimate', input: { items: [] } });
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { type: 'draft_preview', id: '2', tool: 'create_estimate', input: { customer_name: 'Acme' } });
});

it('skips input that cannot be parsed yet', () => {
  const events = [];
  const emit = createDraftPreviewEmitter((e) => events.push(e));
  emit({ id: '1', name: 'create_estimate', get input() { throw new SyntaxError('bad JSON'); } });
  assert.deepEqual(events, []);
});

it('reads the new record from the result', () => {
  assert.deepEqual(createdRecord('create_estimate', { success: true, data: { data: { id: 42, custom_number: 'E-7' } } }), { id: 42, number: 'E-7' });
  assert.deepEqual(createdRecord('create_bill', { success: true, data: { data: { id: '9' } } }), { id: 9 });
  assert.equal(createdRecord('create_estimate', { success: false }), null);
  assert.equal(createdRecord('create_estimate', { success: true, data: { success: false, message: 'no' } }), null);
  assert.equal(createdRecord('list_estimates', { success: true, data: { data: { id: 1 } } }), null);
});

it('streams the input of create tools eagerly, loaded directly or through tool search', () => {
  for (const tools of [getAnthropicTools(), getAnthropicToolsForToolSearch()]) {
    const eager = tools.filter((t) => t.eager_input_streaming === true).map((t) => t.name);
    assert.deepEqual(eager.sort(), [...DRAFT_TOOLS].sort());
  }
});

it('asks for the display name first and never sends it to the API', async () => {
  const tools = getAnthropicTools();
  for (const [name, key] of Object.entries(NAME_KEYS)) {
    const schema = tools.find((t) => t.name === name).input_schema;
    assert.equal(Object.keys(schema.properties)[0], key, name);
    assert.ok(!schema.required.includes(key), name);

    sentToApi.length = 0;
    await inTenant(() => executeMcpTool(name, { [key]: 'Acme', items: [{ title: 'x', qty: 1, sales_price: 2 }] }));
    assert.equal(sentToApi.length, 1, name);
    assert.ok(!JSON.stringify(sentToApi[0]).includes('Acme'), name);
  }
});

it('sends eager input streaming on streamed requests only, leaving the caller\'s tools as they were', async () => {
  const tools = getAnthropicToolsForToolSearch(['create_estimate', 'list_estimates']);
  const before = structuredClone(tools);
  const sent = {};
  const real = anthropicClient;
  const reply = { id: 'm', model: 'claude-sonnet-4-6', content: [], usage: {} };
  __setAnthropicClientForTests({
    messages: {
      create: async (params) => { sent.create = params; return reply; },
      stream: (params) => {
        sent.stream = params;
        return { finalMessage: async () => reply, async *[Symbol.asyncIterator]() {} };
      },
    },
  });
  try {
    await createMessage({ model: 'claude-sonnet-4-6', tools });
    await streamMessage({ model: 'claude-sonnet-4-6', tools });
  } finally {
    __setAnthropicClientForTests(real);
  }
  assert.ok(sent.create.tools.every((t) => !('eager_input_streaming' in t)));
  assert.deepEqual(sent.create.tools, before.map(({ eager_input_streaming, ...tool }) => tool));
  assert.equal(sent.stream.tools.find((t) => t.name === 'create_estimate').eager_input_streaming, true);
  assert.deepEqual(tools, before);
});

it('hands each partial tool input to onToolInput', async () => {
  const block = { type: 'tool_use', id: 't1', name: 'create_estimate', input: {} };
  const stream = {
    currentMessage: { content: [block] },
    finalMessage: async () => ({ id: 'm', model: 'claude-sonnet-4-6', content: [block], usage: {} }),
    async *[Symbol.asyncIterator]() {
      yield { type: 'content_block_start', index: 0, content_block: block };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{' } };
      yield { type: 'content_block_stop', index: 0 };
    },
  };
  const real = anthropicClient;
  __setAnthropicClientForTests({ messages: { stream: () => stream } });
  const seen = [];
  try {
    await streamMessage({ model: 'claude-sonnet-4-6' }, {}, undefined, undefined, undefined, undefined, (b) => seen.push(b));
  } finally {
    __setAnthropicClientForTests(real);
  }
  assert.deepEqual(seen, [block]);
});

describe('agent loop with a create tool', () => {
  const input = { customer_name: 'Acme', customer_id: 5, items: [{ title: 'x', qty: 1, sales_price: 2 }] };

  async function run(stopReason) {
    const create = anthropicClient.messages.create;
    const replies = [
      { stop_reason: stopReason, content: [{ type: 'tool_use', id: 't1', name: 'create_estimate', input }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] },
    ];
    let call = 0;
    anthropicClient.messages.create = async () => ({
      id: `msg_${call}`, model: 'claude-sonnet-4-6', usage: { input_tokens: 10, output_tokens: 5 }, ...replies[call++],
    });
    const events = [];
    sentToApi.length = 0;
    try {
      const agent = new BaseAgent('nova', AGENT_DEFINITIONS.nova);
      await inTenant(() => agent.runWithEvents('estimate for Acme', { model: 'claude-sonnet-4-6' }, (e) => events.push(e)));
    } finally {
      anthropicClient.messages.create = create;
    }
    return events.filter((e) => ['draft_preview', 'tool_use', 'tool_result'].includes(e.type));
  }

  it('sends the complete input as a last preview and the new record with the result', async () => {
    const events = await run('tool_use');
    assert.deepEqual(events.map((e) => e.type), ['draft_preview', 'tool_use', 'tool_result']);
    assert.deepEqual(events[0], { type: 'draft_preview', id: 't1', tool: 'create_estimate', input });
    assert.deepEqual(events[2].record, { id: 42, number: 'E-7' });
  });

  it('does not show Saved when the backend answers 200 with success false', async () => {
    const api = httpClient.request;
    httpClient.request = async () => ({ data: { success: false, message: 'Customer is inactive' } });
    try {
      const result = (await run('tool_use')).find((e) => e.type === 'tool_result');
      assert.deepEqual([result.success, result.error, result.record], [false, 'Customer is inactive', undefined]);
    } finally {
      httpClient.request = api;
    }
  });

  it('does not create from input cut off at max_tokens', async () => {
    const events = await run('max_tokens');
    assert.equal(sentToApi.length, 0);
    const result = events.find((e) => e.type === 'tool_result');
    assert.equal(result.success, false);
    assert.equal(result.record, undefined);
  });
});

/** The real SDK stream parser over a faked response: each reply is one tool call's raw JSON pieces, or text. */
function fakeSdk(replies) {
  const requests = [];
  const fetch = async (_url, init) => {
    const reply = replies[requests.length];
    requests.push(JSON.parse(init.body));
    const call = reply.tool;
    const events = [
      { type: 'message_start', message: { id: `msg_${requests.length}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: call ? { type: 'tool_use', id: 't1', name: call, input: {} } : { type: 'text', text: '' } },
      ...(call
        ? reply.pieces.map((p) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } }))
        : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }]),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  };
  return { client: new Anthropic({ apiKey: 'test', fetch }), requests };
}

describe('strict check of a streamed tool input', () => {
  // An unescaped inch mark: the SDK's partial parser cuts the title short and raises nothing.
  const broken = ['{"customer_id": 5, "items": [{"title": "2" pipe", ', '"qty": 3, "sales_price": 2}]}'];
  const valid = ['', '{"customer_id": 5, "items": [{"title": "2\\" pipe", ', '"qty": 3, "sales_price": 2}]}'];

  async function withSdk(replies, fn) {
    const real = anthropicClient;
    const fake = fakeSdk(replies);
    __setAnthropicClientForTests(fake.client);
    try {
      return { out: await fn(), requests: fake.requests };
    } finally {
      __setAnthropicClientForTests(real);
    }
  }

  const stream = (pieces) => withSdk([{ tool: 'create_estimate', pieces }], () => streamMessage({ model: 'claude-sonnet-4-6', max_tokens: 100, messages: [] }));

  it('marks a call whose JSON does not parse', async () => {
    const { out } = await stream(broken);
    assert.equal(out.message.content[0].input.items[0].title, '2'); // altered without an error
    assert.deepEqual([...out.invalidInputIds], ['t1']);
  });

  it('accepts valid JSON and a tool with no arguments', async () => {
    assert.equal((await stream(valid)).out.invalidInputIds.size, 0);
    assert.equal((await stream([''])).out.invalidInputIds.size, 0);
  });

  async function run(pieces) {
    const events = [];
    sentToApi.length = 0;
    const { requests } = await withSdk([{ tool: 'create_estimate', pieces }, {}], () => inTenant(() => (
      new BaseAgent('nova', AGENT_DEFINITIONS.nova).runWithEvents(
        'estimate for Acme',
        { model: 'claude-sonnet-4-6', _streamText: true },
        (e) => events.push(e),
      )
    )));
    return { requests, result: events.find((e) => e.type === 'tool_result') };
  }

  it('does not create from input that was altered by the parser', async () => {
    const { requests, result } = await run(broken);
    assert.equal(sentToApi.length, 0);
    assert.equal(result.success, false);
    const [call, answer] = requests[1].messages.slice(-2);
    assert.deepEqual(Object.keys(call.content[0]).sort(), ['id', 'input', 'name', 'type']);
    assert.equal(answer.content[0].tool_use_id, 't1');
    assert.equal(answer.content[0].is_error, true);
  });

  it('creates from valid streamed input', async () => {
    const { result } = await run(valid);
    assert.equal(result.success, true);
    assert.equal(sentToApi.length, 1);
    assert.ok(JSON.stringify(sentToApi[0]).includes('2\\" pipe'));
  });
});
