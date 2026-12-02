/**
 * Aegis token use. Savings must not change what Aegis can see: only empty values, markup and repetition are removed.
 * The model is faked; nothing reaches Anthropic or a database.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

await import('../../src/mcp/tools/index.js');
const { compactForModel, compactSnapshot } = await import('../../src/governance/pipeline/compactContext.js');
const { buildMasterMessage, buildCatalogBlock } = await import('../../src/governance/pipeline/contextBuilder.js');
const { initializeGovernanceAgents, getGovernanceAgent } = await import('../../src/governance/agents/registry.js');
const { __setAnthropicClientForTests } = await import('../../src/llm/anthropicClient.js');

describe('compacting what Aegis reads', () => {
  it('drops empty values but keeps zero and false', () => {
    assert.deepEqual(
      compactForModel({ a: 0, b: false, c: null, d: '', e: [], f: {}, g: { h: null }, i: [{ j: 1, k: '' }] }),
      { a: 0, b: false, i: [{ j: 1 }] },
    );
  });
  it('removes HTML markup and keeps the words and comparisons', () => {
    assert.deepEqual(compactForModel({ d: '<p><strong>5 year</strong> warranty &amp; parts</p>', r: 'margin < 20% and qty > 3' }), { d: '5 year warranty & parts', r: 'margin < 20% and qty > 3' });
  });
  it('keeps each credit invoice\'s own fields but not its line items or customer copy', () => {
    const out = compactSnapshot({ ids: { customer_id: 7, job_id: null }, enrichment: { invoices: [{ id: 1, status: 'overdue', balanceDue: 0, sections: [{ items: [{}] }], line_items: [1], customer: { name: 'x' } }] }, notes: [], errors: [] }, {});
    assert.deepEqual(out, { ids: { customer_id: 7 }, enrichment: { invoices: [{ id: 1, status: 'overdue', balanceDue: 0 }] } });
  });
  it('does not repeat a live record that is already merged into the payload', () => {
    const live = { id: 5, status: 'draft', notes: '' };
    assert.equal(compactSnapshot({ enrichment: { from_api: live } }, { id: 5, status: 'draft', notes: '', extra: 1 }), null);
    assert.deepEqual(compactSnapshot({ enrichment: { from_api: live } }, { id: 5 }), { enrichment: { from_api: { id: 5, status: 'draft' } } });
  });
  it('keeps errors, so missing data is still reported', () => {
    assert.deepEqual(compactSnapshot({ errors: ['invoice list failed'] }, {}), { errors: ['invoice list failed'] });
  });
});

describe('Aegis message', () => {
  const catalog = { policies: [{ name: 'Margin', content: 'Gross profit under 20% needs approval.' }], rules: [] };
  const args = { eventType: 'estimate.created', payload: { estimate_id: 1, notes: '', grossProfitPercentage: 12 }, companyId: '1', agentKey: 'aegis', catalog };
  it('is compact JSON without empty fields, and says what a missing field means', () => {
    const message = buildMasterMessage(args);
    assert.ok(message.includes('{"estimate_id":1,"grossProfitPercentage":12}'));
    assert.match(message, /absent field is empty/i);
  });
  it('can leave the catalog out, to send it as its own cacheable block', () => {
    assert.match(buildCatalogBlock(catalog, 'estimate.created'), /Gross profit under 20%/);
    assert.doesNotMatch(buildMasterMessage({ ...args, includeCatalog: false }), /Gross profit under 20%/);
  });
});

describe('Aegis model calls', () => {
  initializeGovernanceAgents();
  const agent = () => getGovernanceAgent('aegis');
  const done = { id: 'msg_end', stop_reason: 'end_turn', content: [{ type: 'text', text: '{"verdict":"pass","findings":[]}' }], usage: { input_tokens: 1, output_tokens: 1 } };
  const fake = (reply) => {
    const sent = [];
    __setAnthropicClientForTests({ messages: { create: async (params) => { sent.push(params); return reply(sent.length); } } });
    return sent;
  };
  afterEach(() => __setAnthropicClientForTests({ messages: { create: async () => done } }));

  it('offers only the lookups a check can need', () => {
    assert.deepEqual(agent().getTools().map((t) => t.name).sort(), ['get_customer_details', 'get_estimate_details', 'get_invoice_details', 'get_product_details', 'list_invoices']);
  });
  it('caches the instructions and catalog, and does not pay to cache a one-off event payload', async () => {
    const sent = fake(() => done);
    await agent().run('EVENT BODY', { catalogBlock: 'CATALOG BODY' });
    const [call] = sent;
    assert.ok(call.system.at(-1).cache_control);
    assert.deepEqual(call.messages[0].content.map((b) => [b.text, Boolean(b.cache_control)]), [['CATALOG BODY', true], ['EVENT BODY', false]]);
  });
  it('caches the transcript once a second round rereads it', async () => {
    const sent = fake((n) => (n === 1 ? { ...done, id: 'msg_1', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'no_such_tool', input: {} }] } : done));
    await agent().run('EVENT BODY', {});
    assert.equal(sent.length, 2);
    assert.ok(sent[1].messages.at(-1).content.at(-1).cache_control);
  });
  it('stops looking things up after a few rounds and makes Aegis answer', async () => {
    const sent = fake((n) => ({ ...done, id: `msg_${n}`, stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${n}`, name: 'no_such_tool', input: {} }] }));
    await agent().run('EVENT BODY', {});
    assert.equal(sent.length, 6);
    assert.deepEqual(sent.at(-1).tool_choice, { type: 'none' });
  });
});
