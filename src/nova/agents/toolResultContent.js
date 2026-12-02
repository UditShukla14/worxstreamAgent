/**
 * Build the model-facing `tool_result` block for a tool call.
 * - flags failures with `is_error` so the model treats them as errors
 * - caps oversized payloads so one big list does not bloat every later round
 *   (the full result still goes to toolResultPayloads for UI presentation).
 *   Lists are condensed row by row so the model gets valid JSON and the pagination;
 *   a raw character cut is only the fallback for payloads with no row list.
 */

import { config } from '../../config/index.js';

const DEFAULT_MAX_CHARS = 30000;

function maxChars() {
  const n = config.agentRuntime?.toolResultMaxChars;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_CHARS;
}

const MAX_TEXT_CHARS = 200;
const MAX_NESTED_ITEMS = 3;
const IDENTITY_KEY_RE = /^(id|label|title|value|status|number|email|total|amount)$|name$|number$/i;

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

/** Drop empty fields and shorten long text; `deep` also reduces nested records to their identifying fields. */
function condense(value, deep, level = 0) {
  if (typeof value === 'string') {
    return value.length > MAX_TEXT_CHARS ? `${value.slice(0, MAX_TEXT_CHARS)}…` : value;
  }
  if (Array.isArray(value)) {
    const kept = deep ? value.slice(0, MAX_NESTED_ITEMS) : value;
    const out = kept.map((v) => condense(v, deep, level + 1));
    if (kept.length < value.length) out.push(`+${value.length - kept.length} more`);
    return out;
  }
  if (!isObject(value)) return value;
  let entries = Object.entries(value).filter(([, v]) => !isEmpty(v));
  if (deep && level > 0) {
    const identity = entries.filter(([k, v]) => IDENTITY_KEY_RE.test(k) && typeof v !== 'object');
    entries = identity.length ? identity : entries.filter(([, v]) => typeof v !== 'object');
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, condense(v, deep, level + 1)]));
}

/** Fit a list result under `limit` as valid JSON, or null when there is no row list to work with. */
function fitRowList(result, limit) {
  const list = findRowList(result);
  if (!list) return null;
  const total = list.rows.length;
  const build = (rows) => {
    const omitted = total - rows.length;
    return JSON.stringify({
      ...replaceAt(result, list.path, rows),
      condensed: {
        rows_shown: rows.length,
        rows_in_result: total,
        note: omitted
          ? `Only the first ${rows.length} of ${total} rows fit. Rows are condensed. To read the rest, call again with limit ${rows.length} and the following page numbers; ignore pagination.next_page for this call.`
          : 'All rows are present. Long text is shortened and nested records may be reduced to identifying fields; use the details tool for a full record.',
      },
    });
  };

  let rows = list.rows;
  for (const deep of [false, true]) {
    rows = list.rows.map((row) => condense(row, deep));
    const text = build(rows);
    if (text.length <= limit) return text;
  }
  // Still too big: keep as many whole rows as fit.
  for (let count = total - 1; count > 0; count -= 1) {
    const text = build(rows.slice(0, count));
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
