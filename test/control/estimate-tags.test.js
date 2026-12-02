/**
 * Aegis business tags for new estimates. Shown in Control Tower only: nothing is written to WorxStream.
 * The model, the product lookup and the credit check are faked.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

const { shouldTagEvent, parseTags, generateEstimateTags } = await import('../../src/governance/pipeline/estimateTags.js');
const { config } = await import('../../src/config/index.js');

const payload = { id: 1, tags: ['Vendor: Goodman'], sections: [{ items: [{ productId: 5, qty: 1 }, { productId: 5, qty: 2 }] }] };
const reply = (text) => ({ content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 20 } });
const deps = (over = {}) => {
  const sent = [];
  const looked = [];
  return {
    sent,
    looked,
    create: async (params, meta) => { sent.push({ params, meta }); return reply('{"tags":["ProductType: Accessories","vendor:  Mitsubishi ","Vendor: Goodman","Mood: Happy","ProductType: accessories"]}'); },
    lookup: async (id) => { looked.push(id); return { title: 'Remote', brand: 'MITSUBISHI', description: 'x'.repeat(500) }; },
    check: async () => null,
    ...over,
  };
};
const run = (d, extra = {}) => generateEstimateTags({ companyId: 'c1', userId: '7', eventType: 'estimate.created', payload, ...extra }, d);

describe('which events are tagged', () => {
  it('only new estimates, however WorxStream spells the event', () => {
    assert.ok(shouldTagEvent('estimate.created') && shouldTagEvent('estimate_created'));
    for (const e of ['estimate.updated', 'invoice.created', '']) assert.equal(shouldTagEvent(e), false);
  });
});

describe('reading the model reply', () => {
  it('keeps "Category: Value" tags of known categories, tidied and without repeats', () => {
    assert.deepEqual(
      parseTags('```json\n{"tags":["producttype:Accessories","Vendor: Mitsubishi","VENDOR: mitsubishi","Mood: Happy","Vendor:","just words",7]}\n```'),
      ['ProductType: Accessories', 'Vendor: Mitsubishi'],
    );
  });
  it('returns null when the reply is not the asked JSON', () => {
    assert.equal(parseTags('I think accessories'), null);
    assert.equal(parseTags('{"tags":"x"}'), null);
  });
});

describe('tagging a new estimate', () => {
  it('returns tags the estimate does not already have', async () => {
    const d = deps();
    const r = await run(d);
    assert.deepEqual([r.status, r.tags, r.tokens], ['generated', ['ProductType: Accessories', 'Vendor: Mitsubishi'], 120]);
  });
  it('uses the cheaper model, bills Control Tower and sends the product brand once per product', async () => {
    const d = deps();
    await run(d);
    assert.equal(d.sent[0].params.model, config.anthropic.fastModel);
    assert.deepEqual([d.sent[0].meta.agentKey, d.sent[0].meta.companyId, d.sent[0].meta.phase], ['aegis', 'c1', 'governance']);
    assert.deepEqual(d.looked, [5]);
    const text = d.sent[0].params.messages[0].content;
    assert.match(text, /MITSUBISHI/);
    assert.doesNotMatch(text, /x{100}/);
  });
  it('still tags when a product cannot be looked up', async () => {
    const r = await run(deps({ lookup: async () => { throw new Error('404'); } }));
    assert.equal(r.status, 'generated');
  });
  it('spends nothing without credit', async () => {
    const d = deps({ check: async () => ({ reason: 'exhausted', message: 'Control Tower credit is used up.' }) });
    const r = await run(d);
    assert.deepEqual([r.status, r.tags, r.note, d.sent.length, d.looked.length], ['skipped', [], 'Control Tower credit is used up.', 0, 0]);
  });
  it('says so when there is nothing to tag', async () => {
    const r = await run(deps({ create: async () => reply('{"tags":[]}') }));
    assert.deepEqual([r.status, r.tags], ['none', []]);
  });
  it('never throws: a failed or unreadable model call is reported', async () => {
    for (const create of [async () => { throw new Error('overloaded'); }, async () => reply('nope')]) {
      const r = await run(deps({ create }));
      assert.deepEqual([r.status, r.tags], ['error', []]);
      assert.ok(r.note);
    }
  });
});
