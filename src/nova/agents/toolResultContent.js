/**
 * Build the model-facing `tool_result` block for a tool call.
 * - flags failures with `is_error` so the model treats them as errors
 * - caps oversized payloads so one big list does not bloat every later round
 *   (the full result still goes to toolResultPayloads for UI presentation).
 *   Oversized lists lose empty fields, then whole rows, so the model still gets valid JSON and the pagination;
 *   a raw character cut is only the fallback for payloads with no row list.
 */

import { config } from '../../config/index.js';

const DEFAULT_MAX_CHARS = 100000; // about 25k tokens

function maxChars() {
  const n = config.agentRuntime?.toolResultMaxChars;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_CHARS;
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isEmpty = (v) => v == null || v === ''
  || (Array.isArray(v) && v.length === 0)
  || (isObject(v) && Object.keys(v).length === 0);

/** The heaviest array of objects in the result: the list that made it too big. */
function findRowList(node, path = [], depth = 0) {
  if (Array.isArray(node)) {
    return node.length && node.every(isObject) ? { path, rows: node, size: JSON.stringify(node).length } : null;
  }
  if (!isObject(node) || depth >= 5) return null;
  let best = null;
  for (const [key, value] of Object.entries(node)) {
    const found = findRowList(value, [...path, key], depth + 1);
    if (found && (!best || found.size > best.size)) best = found;
  }
  return best;
}

/** Copy of `node` with the value at `path` replaced (the original feeds the UI and stays untouched). */
function replaceAt(node, [key, ...rest], value) {
  if (key === undefined) return value;
  const copy = Array.isArray(node) ? [...node] : { ...node };
  copy[key] = replaceAt(node[key], rest, value);
  return copy;
}

/** Copy without null, "", [] and {} fields; every other value is kept as is. */
function dropEmpty(value) {
  if (Array.isArray(value)) return value.map(dropEmpty);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, dropEmpty(v)]).filter(([, v]) => !isEmpty(v)),
  );
}

/** Fit a list result under `limit` as valid JSON, or null when there is no row list to work with. */
function fitRowList(result, limit) {
  const list = findRowList(result);
  if (!list) return null;
  const total = list.rows.length;
  const rows = list.rows.map(dropEmpty);
  const build = (count) => JSON.stringify({
    ...replaceAt(result, list.path, rows.slice(0, count)),
    condensed: {
      rows_shown: count,
      rows_in_result: total,
      note: count < total
        ? `Only the first ${count} of ${total} rows fit. To read the rest, call again with limit ${count} and the following page numbers; ignore pagination.next_page for this call.`
        : 'All rows are present; only empty fields were removed.',
    },
  });

  // Whole rows only: drop from the end until the result fits.
  for (let count = total; count > 0; count -= 1) {
    const text = build(count);
    if (text.length <= limit) return text;
  }
  return null;
}

export function serializeToolResult(result, limit = maxChars()) {
  const json = JSON.stringify(result);
  if (json.length <= limit) return json;
  const fitted = fitRowList(result, limit);
  if (fitted) return fitted;
  return JSON.stringify({
    success: result?.success !== false,
    truncated: true,
    original_chars: json.length,
    note: 'Result was too large and was cut off. Narrow the filters, lower the page size, or request fewer records.',
    partial: json.slice(0, limit),
  });
}

export function buildToolResultBlock(toolUseId, result) {
  const block = {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: serializeToolResult(result),
  };
  if (result && result.success === false) block.is_error = true;
  return block;
}

/**
 * One-line, user-facing summary of a tool result for the chat timeline
 * ("25 of 340 results", the error text, …). Never includes raw payloads.
 */
export function summarizeToolResult(result) {
  if (!result) return '';
  if (result.success === false) return String(result.error || 'Failed').replace(/\s+/g, ' ').slice(0, 160);
  const d = result.data;
  const findArr = (x, depth = 0) => {
    if (Array.isArray(x)) return x;
    if (x && typeof x === 'object' && depth < 4) {
      for (const k of ['data', 'items', 'results', 'rows', 'list', 'records']) {
        const a = findArr(x[k], depth + 1);
        if (a) return a;
      }
    }
    return null;
  };
  const arr = findArr(d);
  if (arr) {
    const total = [d?.total, d?.meta?.total, d?.data?.total, d?.data?.meta?.total].find((n) => Number.isFinite(Number(n)));
    const word = (n) => (n === 1 ? 'result' : 'results');
    return total != null && Number(total) > arr.length
      ? `${arr.length} of ${Number(total)} ${word(Number(total))}`
      : `${arr.length} ${word(arr.length)}`;
  }
  const msg = d?.message ?? result.message;
  if (typeof msg === 'string' && msg.trim()) return msg.replace(/\s+/g, ' ').slice(0, 120);
  return 'Done';
}
