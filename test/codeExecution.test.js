/**
 * Code execution: tool setup, sandbox files, billing, and the agent loop with a fake model.
 */

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

await import('../src/mcp/tools/index.js');
const { AGENT_DEFINITIONS } = await import('../src/nova/agents/agentDefinitions.js');
const { BaseAgent } = await import('../src/nova/agents/BaseAgent.js');
const { anthropicClient } = await import('../src/llm/anthropicClient.js');
const { attachmentTables } = await import('../src/nova/agents/attachments.js');
const { computeEventCost } = await import('../src/analytics/costing.js');
const code = await import('../src/llm/codeExecution.js');
const { config } = await import('../src/config/index.js');

describe('code execution setup', () => {
  it('opens only the read tools to code, and loads them up front', () => {
    const tools = code.withCodeExecution([
      { name: 'workspaces_query_rows', defer_loading: true },
      { name: 'workspaces_create_row', defer_loading: true },
    ]);
    assert.deepEqual(tools[0].allowed_callers, ['direct', 'code_execution_20260120']);
    assert.equal(tools[0].defer_loading, false);
    assert.equal(tools[1].allowed_callers, undefined);
    assert.equal(tools.at(-1).type, 'code_execution_20260120');
  });

  it('is off for models that cannot call tools from code', () => {
    assert.equal(code.modelSupportsCodeExecution('claude-sonnet-4-6'), true);
    assert.equal(code.modelSupportsCodeExecution('claude-haiku-4-5'), false);
  });

  it('puts no cache breakpoint on the result of a call made by code', async () => {
    const { withMessageCache } = await import('../src/llm/promptCache.js');
    const messages = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', caller: { type: 'code_execution_20260120' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }] },
    ];
    assert.equal(withMessageCache(messages), messages);
  });

  it('leaves calls made by code out of the history', () => {
    const messages = [
      { role: 'user', content: 'compare' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'workspaces_query_rows', caller: { type: 'code_execution_20260120' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x'.repeat(100) }] },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ];
    assert.deepEqual(code.withoutCodeCalls(messages), [messages[0], messages[3]]);
  });
});

describe('sandbox time billing', () => {
  it('charges at least five minutes, with the markup', () => {
    const cost = computeEventCost({ model: 'claude-sonnet-4-6', usage: code.codeExecutionUsage(20), markupRate: 0.5 });
    assert.equal(cost.codeExecutionSeconds, 20);
    assert.equal(cost.providerMicros, Math.round((300 / 3600) * config.codeExecution.usdPerHour * 1e6));
    assert.equal(cost.billableMicros, Math.round(cost.providerMicros * 1.5));
  });

  it('charges the real time when longer, and nothing when the sandbox was not used', () => {
    assert.equal(code.codeExecutionUsd(7200), 2 * config.codeExecution.usdPerHour);
    assert.equal(code.codeExecutionUsd(0), 0);
  });
});

describe('sandbox files', () => {
  it('deletes every uploaded and produced file', async () => {
    const deleted = [];
    const files = code.sandboxFiles({
      files: {
        upload: async () => ({ id: 'up' }),
        retrieveMetadata: async () => ({ filename: 'chart.png' }),
        delete: async (id) => { deleted.push(id); },
      },
    });
    assert.deepEqual(await files.upload({ name: 'a.csv', buffer: Buffer.from('a\n1\n') }), { type: 'container_upload', file_id: 'up' });
    assert.equal(await files.download('out'), null); // not a table: not read
    await files.release();
    assert.deepEqual(deleted.sort(), ['out', 'up']);
  });
});

describe('agent loop with code execution', () => {
  const original = {};
  let sent;
  let deleted;
  beforeEach(() => {
    original.create = anthropicClient.messages.create;
    original.files = anthropicClient.files;
    sent = [];
    deleted = [];
    anthropicClient.files = {
      upload: async () => ({ id: 'file_in' }),
      retrieveMetadata: async () => ({ filename: 'result.csv' }),
      download: async () => new Response('sku,cost\nA,3\n'),
      delete: async (id) => { deleted.push(id); },
    };
  });
  afterEach(() => {
    anthropicClient.messages.create = original.create;
    anthropicClient.files = original.files;
  });

  const reply = (stop_reason, content) => ({
    id: `msg_${sent.length}`, model: 'claude-sonnet-4-6', stop_reason, content,
    container: { id: 'cont_1' }, usage: { input_tokens: 10, output_tokens: 5 },
  });
  const run = (context, tables = []) => {
    const agent = new BaseAgent('nova', AGENT_DEFINITIONS.nova);
    return attachmentTables.run(tables, () => agent.runWithEvents('compare', { model: 'claude-sonnet-4-6', ...context }));
  };

  it('uploads the file, keeps the container, refuses writes from code, reads the result file and cleans up', async () => {
    const replies = [
      () => reply('tool_use', [
        { type: 'server_tool_use', id: 's1', name: 'code_execution', input: {} },
        { type: 'tool_use', id: 't1', name: 'workspaces_create_page', input: { title: 'x' }, caller: { type: 'code_execution_20260120', tool_id: 's1' } },
      ]),
      () => reply('end_turn', [
        { type: 'code_execution_tool_result', tool_use_id: 's1', content: { content: [{ file_id: 'file_out' }] } },
        { type: 'text', text: 'Done.' },
      ]),
    ];
    anthropicClient.messages.create = async (params) => { sent.push(structuredClone(params)); return replies[sent.length - 1](); };

    const tables = [];
    const result = await run({ _codeExecution: true, _dataFiles: [{ name: 'a.csv', buffer: Buffer.from('a\n1\n') }] }, tables);

    assert.equal(result.rawText, 'Done.');
    assert.equal(sent[0].messages.at(-1).content[0].type, 'container_upload');
    assert.ok(sent[0].tools.some((t) => t.type === 'code_execution_20260120'));
    assert.equal(sent[1].container, 'cont_1');
    const answer = sent[1].messages.at(-1).content;
    assert.equal(answer.length, 1);
    assert.equal(answer[0].is_error, true);
    assert.match(answer[0].content, /Code cannot call this tool/);
    assert.equal(tables[0].file, 'result.csv');
    assert.deepEqual(tables[0].rows, [['A', 3]]);
    assert.deepEqual(deleted.sort(), ['file_in', 'file_out']);
    assert.ok(!JSON.stringify(result.agentTranscript).includes('workspaces_create_page'));
  });

  it('adds nothing when code execution is off', async () => {
    anthropicClient.messages.create = async (params) => { sent.push(params); return reply('end_turn', [{ type: 'text', text: 'ok' }]); };
    await run({ _dataFiles: [{ name: 'a.csv', buffer: Buffer.from('a') }] });
    assert.ok(!sent[0].tools.some((t) => t.name === 'code_execution'));
    assert.equal(sent[0].container, undefined);
  });
});
