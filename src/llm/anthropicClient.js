/**
 * Shared Anthropic client — every Messages API call records official usage.
 */

import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config/index.js';
import { recordUsageAsync } from '../analytics/recordUsage.js';
import { fitCallToBudget, getCreditBudget, noteCallCost } from '../analytics/creditGuard.js';
import { codeExecutionUsage, sandboxFiles } from './codeExecution.js';

let client = new Anthropic({ apiKey: config.anthropic.apiKey });

/** Tests only: replace the SDK client with a fake. */
export function __setAnthropicClientForTests(fake) {
  client = fake;
}

/** Sandbox files for one chat turn (see codeExecution.js). */
export const createSandboxFiles = () => sandboxFiles(client);

/** Bill one turn's sandbox time to the company wallet. `id` keeps a retry from charging twice. */
export async function recordCodeExecution(seconds, meta = {}, model = config.anthropic.model, id = '') {
  const usage = codeExecutionUsage(seconds);
  const recorded = recordUsageAsync(meta, usage, model, model, id ? { messageId: `sandbox:${id}` } : {});
  const budget = getCreditBudget();
  if (budget) {
    noteCallCost(budget, { model, usage });
    budget.pending.push(recorded);
  }
  await recorded;
}

/**
 * Eager input streaming turns off the API's check of tool input. Only a streamed call has the raw JSON
 * to check instead (see streamMessage), so any other request goes without it.
 */
function withoutEagerInput(params) {
  if (!params.tools?.some((t) => t.eager_input_streaming)) return params;
  return { ...params, tools: params.tools.map(({ eager_input_streaming, ...tool }) => tool) };
}

/**
 * @typedef {object} LlmCallMeta
 * @property {string} [companyId]
 * @property {string} [userId]
 * @property {string} [conversationId]
 * @property {string} [requestId]
 * @property {string} [phase]
 * @property {string} [agentKey]
 * @property {string} [model]
 */

/**
 * @param {import('@anthropic-ai/sdk').Anthropic.MessageCreateParams} params
 * @param {LlmCallMeta} [meta]
 * @param {{ signal?: AbortSignal }} [requestOptions] forwarded to the SDK (abort support)
 * @returns {Promise<import('@anthropic-ai/sdk').Anthropic.Message>}
 */
export async function createMessage(params, meta = {}, requestOptions = undefined) {
  // Inside a chat turn the call is first fitted to the company's remaining credit (see creditGuard.js).
  const budget = getCreditBudget();
  const sent = withoutEagerInput(budget ? fitCallToBudget(budget, params) : params);
  const response = requestOptions
    ? await client.messages.create(sent, requestOptions)
    : await client.messages.create(sent);
  const recorded = recordUsageAsync(meta, response.usage, sent.model || config.anthropic.model, response.model, { messageId: response.id });
  if (budget) {
    noteCallCost(budget, { model: sent.model || config.anthropic.model, responseModel: response.model, usage: response.usage });
    budget.pending.push(recorded);
  }
  return response;
}

/** An empty string is a call with no arguments. */
function isStrictJson(text) {
  if (!text) return true;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stream a message; yields SDK stream events. Records usage from finalMessage().
 *
 * @param {import('@anthropic-ai/sdk').Anthropic.MessageStreamParams} params
 * @param {LlmCallMeta} [meta]
 * @param {(delta: string, blockIndex: number) => void} [onTextDelta]
 * @param {{ signal?: AbortSignal }} [requestOptions] forwarded to the SDK (abort support)
 * @param {{ onDelta?: (delta: string, blockIndex: number) => void, onStop?: (blockIndex: number) => void }} [thinking]
 *   receives extended-thinking text as it streams, and a stop signal when each thinking block ends
 * @param {(block: object) => void} [onBlockStop] gets each finished content block
 * @param {(block: object) => void} [onToolInput] gets a tool_use block each time more of its input arrives
 * @returns {Promise<{ text: string, message: import('@anthropic-ai/sdk').Anthropic.Message, invalidInputIds: Set<string> }>}
 *   `invalidInputIds`: tool_use ids whose streamed input was not valid JSON. The SDK still gives those
 *   blocks an input, parsed leniently, which can differ from what the model wrote.
 */
export async function streamMessage(params, meta = {}, onTextDelta = () => {}, requestOptions = undefined, thinking = undefined, onBlockStop = undefined, onToolInput = undefined) {
  const budget = getCreditBudget();
  const sent = budget ? fitCallToBudget(budget, params) : params;
  const stream = requestOptions ? client.messages.stream(sent, requestOptions) : client.messages.stream(sent);
  let text = '';

  const blockTypes = new Map();
  const toolInputs = new Map(); // block index -> { id, json } as streamed
  try {
    for await (const event of stream) {
      if (event.type === 'content_block_start') {
        blockTypes.set(event.index, event.content_block?.type);
        if (event.content_block?.type === 'tool_use') toolInputs.set(event.index, { id: event.content_block.id, json: '' });
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        text += event.delta.text;
        onTextDelta(event.delta.text, event.index);
      } else if (event.type === 'content_block_delta' && event.delta?.type === 'thinking_delta') {
        thinking?.onDelta?.(event.delta.thinking, event.index);
      } else if (event.type === 'content_block_stop' && blockTypes.get(event.index) === 'thinking') {
        thinking?.onStop?.(event.index);
      }
      if (event.delta?.type === 'input_json_delta') {
        const tool = toolInputs.get(event.index);
        if (tool) tool.json += event.delta.partial_json;
        onToolInput?.(stream.currentMessage?.content?.[event.index]);
      }
      if (event.type === 'content_block_stop') onBlockStop?.(stream.currentMessage?.content?.[event.index]);
    }
    const message = await stream.finalMessage();
    const recorded = recordUsageAsync(
      meta, message?.usage, sent.model || config.anthropic.model, message?.model,
      { messageId: message?.id },
    );
    if (budget) {
      noteCallCost(budget, { model: sent.model || config.anthropic.model, responseModel: message?.model, usage: message?.usage });
      budget.pending.push(recorded);
    }
    const invalidInputIds = new Set([...toolInputs.values()].filter((t) => !isStrictJson(t.json)).map((t) => t.id));
    return { text, message, invalidInputIds };
  } catch (err) {
    // Aborted / failed mid-stream: Anthropic still bills the tokens generated so far.
    const partial = stream.currentMessage;
    if (partial?.usage) {
      const usage = {
        ...partial.usage,
        output_tokens: Math.max(partial.usage.output_tokens || 0, Math.ceil(text.length / 4)),
      };
      const recorded = recordUsageAsync(
        meta, usage, sent.model || config.anthropic.model, partial.model,
        { messageId: partial.id, partial: true },
      );
      if (budget) {
        noteCallCost(budget, { model: sent.model || config.anthropic.model, responseModel: partial.model, usage });
        budget.pending.push(recorded);
      }
    }
    throw err;
  }
}

export { client as anthropicClient };
