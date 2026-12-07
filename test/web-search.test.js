import test from 'node:test';
import assert from 'node:assert/strict';
import { joinTextBlocks, dropUnansweredSearches, collectCitations, formatSources } from '../src/llm/webSearch.js';
import { computeEventCost } from '../src/analytics/costing.js';

test('citation-split text stays one sentence; text around a search is separated', () => {
  assert.equal(joinTextBlocks([
    { type: 'text', text: 'Searching.' },
    { type: 'server_tool_use', id: 'a', name: 'web_search' },
    { type: 'web_search_tool_result', tool_use_id: 'a' },
    { type: 'text', text: 'Rates are ' },
    { type: 'text', text: '5%.' },
  ]), 'Searching.\nRates are 5%.');
});

test('a search without a result is not replayed', () => {
  assert.deepEqual(dropUnansweredSearches([{ type: 'server_tool_use', id: 'a', name: 'web_search' }]), []);
});

test('sources are de-duplicated, http only, and safe markdown', () => {
  const cites = [
    { url: 'https://a.test/x_(1)', title: 'A [x]' },
    { url: 'https://a.test/x_(1)', title: 'again' },
    { url: 'javascript:alert(1)', title: 'bad' },
  ];
  assert.equal(formatSources(collectCitations([{ type: 'text', citations: cites }])),
    '\n\n**Sources**\n- [A  x](https://a.test/x_%281%29)');
});

test('each web search adds $0.01 to the cost of a call', () => {
  const base = { model: 'claude-sonnet-4-6', markupRate: 0 };
  const usage = { input_tokens: 100, output_tokens: 10 };
  const plain = computeEventCost({ ...base, usage });
  const searched = computeEventCost({ ...base, usage: { ...usage, server_tool_use: { web_search_requests: 2 } } });
  assert.equal(searched.providerMicros - plain.providerMicros, 20_000);
});
