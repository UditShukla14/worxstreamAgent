import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { previewOf, toListItem } from '../src/nova/conversations/conversationList.js';

describe('conversation list rows', () => {
  it('previews the first user message, cut to 100 characters', () => {
    assert.equal(previewOf({ content: 'x'.repeat(150) }).length, 100);
    assert.equal(previewOf({ content: [{ type: 'text', text: 'hi' }] }), '[{"type":"text","text":"hi"}]');
  });
  it('falls back for an empty conversation', () => {
    const item = toListItem({ conversation_id: 'c1', created_at: 'a', updated_at: 'b' });
    assert.deepEqual(item, { conversation_id: 'c1', preview: 'New conversation', created_at: 'a', updated_at: 'b', message_count: 0 });
  });
});
