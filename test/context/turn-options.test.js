/**
 * Effort and answer mode: what the composer's two choices change.
 */

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

await import('../../src/mcp/tools/index.js');
const {
  answerModePrompt, apiEffortFor, maxTokensForEffort, normalizeAnswerMode, normalizeEffort, turnSettingsFor,
} = await import('../../src/nova/agents/turnOptions.js');
const { AGENT_DEFINITIONS } = await import('../../src/nova/agents/agentDefinitions.js');
const { BaseAgent } = await import('../../src/nova/agents/BaseAgent.js');
const { anthropicClient } = await import('../../src/llm/anthropicClient.js');
const { turnsToPriorMessages } = await import('../../src/nova/agents/conversationTurns.js');

describe('turn options', () => {
  it('falls back to the defaults for anything unknown', () => {
    assert.equal(normalizeEffort('max'), 'medium');
    assert.equal(normalizeEffort(undefined), 'medium');
    assert.equal(normalizeAnswerMode('essay'), 'chat');
    assert.equal(normalizeAnswerMode('report'), 'report');
  });

  it('medium sends no effort, so a turn is the same as before', () => {
    assert.equal(apiEffortFor('claude-sonnet-4-6', 'medium'), null);
    assert.equal(maxTokensForEffort('claude-sonnet-4-6', 'medium', 16000), 16000);
    assert.deepEqual(turnSettingsFor('medium'), { skipPlan: false, maxContinueSlices: undefined });
  });

  it('maps low and high per model, and sends nothing where effort is rejected', () => {
    assert.equal(apiEffortFor('claude-sonnet-4-6', 'low'), 'low');
    assert.equal(apiEffortFor('claude-sonnet-4-6', 'high'), 'max');
    assert.equal(apiEffortFor('claude-opus-4-5', 'high'), 'high');
    assert.equal(apiEffortFor('claude-opus-5-5', 'high'), 'max');
    assert.equal(apiEffortFor('claude-haiku-4-5', 'high'), null);
    assert.equal(apiEffortFor('claude-sonnet-4-5', 'low'), null);
  });

  it('high gets a bigger answer budget and more tool rounds, low gets less', () => {
    assert.equal(maxTokensForEffort('claude-sonnet-4-6', 'high', 16000), 32000);
    assert.ok(turnSettingsFor('high').maxContinueSlices > turnSettingsFor('low').maxContinueSlices);
    assert.equal(turnSettingsFor('low').skipPlan, true);
  });

  it('chat adds no instructions; research and report do', () => {
    assert.equal(answerModePrompt('chat'), '');
    assert.match(answerModePrompt('research', { webSearch: true }), /Use web_search/);
    assert.match(answerModePrompt('research', { webSearch: false }), /Web search is not available/);
    assert.match(answerModePrompt('report'), /## Recommendations/);
  });

  it('a reopened chat keeps the layout of research and report answers only', () => {
    const turn = (answer_mode) => ({ user: { content: 'q' }, ui: { content: 'a' }, log: { answer_mode } });
    const messages = turnsToPriorMessages([turn('report'), turn('chat')]);
    assert.equal(messages[1].answer_mode, 'report');
    assert.equal('answer_mode' in messages[3], false);
  });
});

describe('effort on the model call', () => {
  const original = anthropicClient.messages.create;
  afterEach(() => { anthropicClient.messages.create = original; });

  const paramsFor = async (effort) => {
    let sent;
    anthropicClient.messages.create = async (params) => {
      sent = params;
      return {
        id: 'm', model: 'claude-sonnet-4-6', stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: 'text', text: 'hi' }],
      };
    };
    await new BaseAgent('nova', AGENT_DEFINITIONS.nova)
      .runWithEvents('hello', { model: 'claude-sonnet-4-6', _effort: effort });
    return sent;
  };

  it('is sent as output_config.effort', async () => {
    assert.deepEqual((await paramsFor('low')).output_config, { effort: 'low' });
    assert.deepEqual((await paramsFor('high')).output_config, { effort: 'max' });
  });

  it('is left out at medium', async () => {
    assert.equal('output_config' in (await paramsFor('medium')), false);
  });
});
