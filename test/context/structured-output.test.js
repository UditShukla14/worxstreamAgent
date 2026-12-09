import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  completeReplyText,
  objectSchema,
  readJsonReply,
  stringSchema,
  withJsonSchema,
} from '../../src/llm/structuredOutput.js';
import { GOVERNANCE_AGENT_DEFINITIONS } from '../../src/governance/agents/definitions.js';

const schema = objectSchema({ name: stringSchema });
const reply = (text, stop_reason = 'end_turn') => ({ stop_reason, content: [{ type: 'text', text }] });

describe('structured output', () => {
  it('adds the schema for supported models and keeps effort', () => {
    const params = withJsonSchema({ model: 'claude-sonnet-4-6', output_config: { effort: 'low' } }, schema);
    assert.deepEqual(params.output_config, { effort: 'low', format: { type: 'json_schema', schema } });
    assert.ok(withJsonSchema({ model: 'claude-haiku-4-5' }, schema).output_config.format);
  });

  it('leaves the request alone for models without it', () => {
    for (const model of ['claude-sonnet-4-5', 'claude-sonnet-4-20250514', 'claude-opus-4-1', 'claude-3-haiku-20240307']) {
      assert.equal(withJsonSchema({ model }, schema).output_config, undefined, model);
    }
  });

  it('reads plain and fenced JSON', () => {
    assert.deepEqual(readJsonReply(reply('{"name":"a"}')), { name: 'a' });
    assert.deepEqual(readJsonReply(reply('```json\n{"name":"a"}\n```')), { name: 'a' });
  });

  it('uses nothing from a refused or cut-off reply', () => {
    assert.equal(readJsonReply(reply('{"name":"a"}', 'refusal')), null);
    assert.equal(completeReplyText(reply('{"name":', 'max_tokens')), '');
    assert.equal(readJsonReply(reply('not json')), null);
  });

  it('closes every object in the policy check schema', () => {
    const check = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'object') {
        assert.equal(node.additionalProperties, false);
        assert.deepEqual(node.required, Object.keys(node.properties));
      }
      Object.values(node).forEach(check);
    };
    check(GOVERNANCE_AGENT_DEFINITIONS.aegis.outputSchema);
  });
});
