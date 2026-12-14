import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { kindOf, previewOf, toListItem } from '../src/nova/conversations/conversationList.js';

describe('conversation list rows', () => {
  it('previews the first user message, cut to 100 characters', () => {
    assert.equal(previewOf({ content: 'x'.repeat(150) }).length, 100);
    assert.equal(previewOf({ content: [{ type: 'text', text: 'hi' }] }), '[{"type":"text","text":"hi"}]');
  });
  it('falls back for an empty conversation', () => {
    const item = toListItem({ conversation_id: 'c1', created_at: 'a', updated_at: 'b' });
    assert.deepEqual(item, { conversation_id: 'c1', kind: 'chat', preview: 'New conversation', created_at: 'a', updated_at: 'b', message_count: 0 });
  });
  it('marks conversations opened by a schedule', () => {
    assert.equal(kindOf('schedule:abc:def'), 'scheduled');
    assert.equal(kindOf('3f2c-uuid'), 'chat');
  });
  it('marks conversations that started in Workspaces', () => {
    assert.equal(kindOf('workspaces:3f2c-uuid'), 'workspaces');
    assert.equal(toListItem({ conversation_id: 'workspaces:x' }).kind, 'workspaces');
  });
  it('leaves out the hidden page context line from the preview', () => {
    const msg = '<page_context app="workspaces" kind="page" id="p1">The user opened Nova.</page_context>\n\nAdd a column';
    assert.equal(previewOf({ content: msg }), 'Add a column');
    assert.equal(previewOf({ content: 'Hello' }), 'Hello');
  });
});
