/**
 * Structured outputs: for calls whose reply is read as data, the API holds the reply to a JSON schema
 * (`output_config.format`). Not usable together with citations (so never on a web search call).
 */

import { stripJsonCodeFence } from '../utils/jsonFence.js';

/** Models that accept `output_config.format`. Anything else gets the plain request: the prompt still asks for JSON. */
const SUPPORTED_RE = /^claude-(?:haiku-(?:4-5|[5-9])|sonnet-(?:4-6|[5-9])|opus-(?:4-[5-9]|[5-9])|fable-|mythos-)/;

export const supportsStructuredOutput = (model) => SUPPORTED_RE.test(String(model || '').toLowerCase());

/** Add the schema to Messages API params, keeping whatever else is in output_config (such as effort). */
export function withJsonSchema(params, schema) {
  if (!supportsStructuredOutput(params.model)) return params;
  return { ...params, output_config: { ...params.output_config, format: { type: 'json_schema', schema } } };
}

/** The reply's text, or '' when it was refused or cut off and so may not match the schema. */
export function completeReplyText(response) {
  if (response?.stop_reason === 'refusal' || response?.stop_reason === 'max_tokens') {
    console.warn(`⚠️ Model reply not usable as data (stop_reason: ${response.stop_reason})`);
    return '';
  }
  return (response?.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}

/** @returns {any|null} the parsed reply; null when there is nothing usable */
export function readJsonReply(response) {
  try {
    // Fence stripping only matters for models without structured outputs.
    return JSON.parse(stripJsonCodeFence(completeReplyText(response)));
  } catch {
    return null;
  }
}

/** Schema helpers: structured outputs needs every object closed, with all its properties required. */
export const objectSchema = (properties) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
export const stringSchema = { type: 'string' };
export const enumSchema = (values) => ({ type: 'string', enum: [...values] });
export const arraySchema = (items) => ({ type: 'array', items });
export const nullableSchema = (schema) => ({ anyOf: [schema, { type: 'null' }] });
