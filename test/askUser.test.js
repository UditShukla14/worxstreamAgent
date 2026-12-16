/**
 * ask_user: the choice questions Nova puts to the user.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ASK_USER_TOOL_NAME, askUserTool, handleAskUser, parseQuestions, questionsAsText } from '../src/nova/agents/askUser.js';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

await import('../src/mcp/tools/index.js');
const { AGENT_DEFINITIONS } = await import('../src/nova/agents/agentDefinitions.js');
const { BaseAgent } = await import('../src/nova/agents/BaseAgent.js');
const { anthropicClient } = await import('../src/llm/anthropicClient.js');
const { withCodeExecution } = await import('../src/llm/codeExecution.js');

const q = { question: 'Which Acme?', multiSelect: false, options: [{ label: 'Acme Corp' }, { label: 'Acme LLC', description: 'Atlanta' }] };

it('accepts 1 to 4 questions with 2 to 6 options', () => {
  assert.deepEqual(parseQuestions({ questions: [q] }), [q]);
  assert.equal(parseQuestions({ questions: [] }), null);
  assert.equal(parseQuestions({ questions: [q, q, q, q, q] }), null);
  assert.equal(parseQuestions({ questions: [{ ...q, options: [{ label: 'one' }] }] }), null);
  assert.equal(parseQuestions({ questions: [{ ...q, question: ' ' }] }), null);
});

it('rejects malformed input and too many options', () => {
  const seven = Array.from({ length: 7 }, (_, i) => ({ label: `o${i}` }));
  for (const bad of [undefined, null, {}, { questions: 'x' }, { questions: [null] }]) {
    assert.equal(parseQuestions(bad), null);
  }
  assert.equal(parseQuestions({ questions: [{ ...q, options: seven }] }), null);
  assert.equal(parseQuestions({ questions: [{ ...q, options: [{ label: 'a' }, { label: ' ' }] }] }), null);
  assert.equal(parseQuestions({ questions: [{ ...q, options: [{ label: 'a' }, null] }] }), null);
});

it('trims text and fills in multiSelect', () => {
  const [parsed] = parseQuestions({ questions: [{ question: ' Which? ', options: [{ label: ' a ', description: ' ' }, { label: 'b' }] }] });
  assert.deepEqual(parsed, { question: 'Which?', multiSelect: false, options: [{ label: 'a' }, { label: 'b' }] });
});

it('writes the questions as readable text', () => {
  const text = questionsAsText([q]);
  assert.match(text, /\*\*Which Acme\?\*\*/);
  assert.match(text, /- Acme LLC: Atlanta/);
  assert.doesNotMatch(text, /1\./);
});

it('numbers several questions', () => {
  const text = questionsAsText([q, { ...q, question: 'Which job?' }]);
  assert.match(text, /^1\. \*\*Which Acme\?\*\*/m);
  assert.match(text, /^2\. \*\*Which job\?\*\*/m);
});

it('describes the tool with its limits in the schema', () => {
  const tool = askUserTool();
  assert.equal(ASK_USER_TOOL_NAME, 'ask_user');
  assert.equal(tool.name, ASK_USER_TOOL_NAME);
  const { questions } = tool.input_schema.properties;
  assert.equal(questions.minItems, 1);
  assert.equal(questions.maxItems, 4);
  assert.equal(questions.items.properties.options.minItems, 2);
  assert.equal(questions.items.properties.options.maxItems, 6);
});

it('returns null without ask_user', () => {
  assert.equal(handleAskUser([{ id: 'a', name: 'list_customers', input: {} }]), null);
});

it('runs no other tool in the same reply and answers every tool_use', () => {
  const out = handleAskUser([
    { id: 'a', name: 'create_estimate', input: {} },
    { id: 'b', name: 'ask_user', input: { questions: [q] } },
  ]);
  assert.deepEqual(out.toolResults.map((r) => r.tool_use_id), ['a', 'b']);
  assert.match(out.toolResults[0].content, /Not run/);
  assert.equal(out.toolResults[0].is_error, true);
  assert.equal(out.toolResults[1].is_error, undefined);
  assert.equal(out.questions.length, 1);
  assert.equal(out.text, questionsAsText(out.questions));
});

it('lets the model continue after bad input', () => {
  const out = handleAskUser([{ id: 'b', name: 'ask_user', input: {} }]);
  assert.equal(out.questions, null);
  assert.equal(out.toolResults[0].is_error, true);
});

it('asks once when ask_user is called twice', () => {
  const ask = (id, input) => ({ id, name: 'ask_user', input });
  const out = handleAskUser([ask('a', {}), ask('b', { questions: [q] }), ask('c', { questions: [q] })]);
  assert.deepEqual(out.toolResults.map((r) => r.tool_use_id), ['a', 'b', 'c']);
  assert.deepEqual(out.toolResults.map((r) => Boolean(r.is_error)), [true, false, true]);
  assert.equal(out.questions.length, 1);
});

it('cannot be called from code', () => {
  const caller = { type: 'code_execution_20260120' };
  assert.equal(withCodeExecution([askUserTool()])[0].allowed_callers, undefined);
  assert.equal(handleAskUser([{ type: 'tool_use', id: 'a', name: 'ask_user', caller, input: { questions: [q] } }]), null);
});

describe('agent loop with ask_user', () => {
  const create = anthropicClient.messages.create;
  afterEach(() => { anthropicClient.messages.create = create; });

  const toolUse = (id, name, input = {}) => ({ type: 'tool_use', id, name, input });
  const ask = toolUse('t2', 'ask_user', { questions: [q] });

  async function run(replies, context = {}) {
    const sent = [];
    const events = [];
    anthropicClient.messages.create = async (params) => {
      sent.push(structuredClone(params));
      const content = replies[sent.length - 1];
      return {
        id: `msg_${sent.length}`,
        model: 'claude-sonnet-4-6',
        stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
        content,
        usage: { input_tokens: 10, output_tokens: 5 },
      };
    };
    const agent = new BaseAgent('nova', AGENT_DEFINITIONS.nova);
    const result = await agent.runWithEvents('estimate for Acme', {
      model: 'claude-sonnet-4-6', _canAskUser: true, ...context,
    }, (e) => events.push(e));
    return { result, events, sent };
  }

  // Every tool_use must be answered by the message right after it.
  function assertPaired(messages) {
    messages.forEach((m, i) => {
      const ids = Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_use').map((b) => b.id) : [];
      if (ids.length) assert.deepEqual(messages[i + 1].content.map((b) => b.tool_use_id), ids);
    });
  }

  it('offers the tool only when the run can ask', async () => {
    const reply = [{ type: 'text', text: 'ok' }];
    const on = await run([reply]);
    const off = await run([reply], { _canAskUser: false });
    assert.ok(on.sent[0].tools.some((t) => t.name === 'ask_user'));
    assert.ok(!off.sent[0].tools.some((t) => t.name === 'ask_user'));
  });

  it('ends the turn with a question event and a valid transcript', async () => {
    const { result, events, sent } = await run([
      [{ type: 'text', text: 'I found two.' }, toolUse('t1', 'list_customers'), ask],
    ]);
    assert.equal(sent.length, 1);
    assert.equal(result.needsInput, true);
    assert.deepEqual(result.questions, [q]);
    assert.equal(result.rawText, `I found two.\n\n${questionsAsText([q])}`);
    assert.deepEqual(result.toolsUsed, []);
    assert.deepEqual(events.filter((e) => e.type === 'question'), [{ type: 'question', questions: [q] }]);
    assert.ok(!events.some((e) => e.type === 'tool_use' || e.type === 'tool_result'));
    assert.deepEqual(result.agentTranscript.map((m) => m.role), ['assistant', 'user', 'assistant']);
    assert.deepEqual(result.agentTranscript.at(-1).content, [{ type: 'text', text: questionsAsText([q]) }]);
    assertPaired(result.agentTranscript);
  });

  it('gives the model another turn after bad input', async () => {
    const { result, events, sent } = await run([
      [toolUse('t2', 'ask_user')],
      [{ type: 'text', text: 'Which customer?' }],
    ]);
    assert.equal(result.rawText, 'Which customer?');
    assert.equal(result.needsInput, undefined);
    assert.ok(!events.some((e) => e.type === 'question' || e.type === 'tool_use'));
    assert.equal(sent[1].messages.at(-1).content[0].is_error, true);
    assertPaired(result.agentTranscript);
  });

  it('keeps the question when a scheduled run takes one tool at a time', async () => {
    const { result } = await run([[toolUse('t1', 'list_customers'), ask]], { _oneToolAtATime: true });
    assert.equal(result.needsInput, true);
    assert.deepEqual(result.agentTranscript[0].content.map((b) => b.id), ['t2']);
    assertPaired(result.agentTranscript);
  });

  it('refuses ask_user called from code', async () => {
    const caller = { type: 'code_execution_20260120', tool_id: 's1' };
    const { result, events, sent } = await run([
      [{ ...ask, caller }],
      [{ type: 'text', text: 'ok' }],
    ]);
    assert.equal(result.rawText, 'ok');
    assert.ok(!events.some((e) => e.type === 'question'));
    assert.match(sent[1].messages.at(-1).content[0].content, /Code cannot call this tool/);
  });
});

it('passes the question through the pipeline and parks a scheduled run', () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const pipeline = source('../src/nova/agents/coworkerPipeline.js');
  assert.match(pipeline, /_canAskUser: true/);
  // A turn that ends on a question leaves the task open, with its pending steps.
  assert.match(pipeline, /else if \(!result\.needsInput && \(executionPlan\?\.mode === 'execute' \|\| resumingContinue\)\)/);
  assert.match(pipeline, /type: 'question',\n\s+question: result\.rawText/);
  assert.match(source('../src/nova/schedules/novaEngine.js'), /result\?\.type === 'question'[\s\S]{0,120}result\.question/);
});
