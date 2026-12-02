/**
 * Shrink what Aegis reads without removing anything a check could use: empty values, HTML markup and repeated records.
 */
import { isDeepStrictEqual } from 'node:util';

const HTML_TAG = /<\/?(?:p|br|div|span|strong|b|em|i|u|ul|ol|li|a|h[1-6]|table|thead|tbody|tr|td|th|img|font|blockquote)\b[^<>]*>/gi;
const ENTITIES = { '&amp;': '&', '&nbsp;': ' ', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

function plainText(value) {
  if (!value.match(HTML_TAG)) return value;
  return value.replace(HTML_TAG, ' ').replace(/&(?:amp|nbsp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]).replace(/\s+/g, ' ').trim();
}

/** @returns the value without nulls, empty strings, arrays and objects; undefined when nothing is left. */
export function compactForModel(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return plainText(value) || undefined;
  if (typeof value !== 'object' || value instanceof Date) return value;
  if (Array.isArray(value)) {
    const list = value.map(compactForModel).filter((v) => v !== undefined);
    return list.length ? list : undefined;
  }
  const entries = Object.entries(value).map(([k, v]) => [k, compactForModel(v)]).filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Parts of a listed invoice that credit checks never read: its own line items and a copy of the customer. */
const INVOICE_BULK = new Set(['sections', 'items', 'line_items', 'invoice_items', 'products', 'customer']);

const withoutBulk = (invoice) => Object.fromEntries(Object.entries(invoice || {}).filter(([k]) => !INVOICE_BULK.has(k)));

/** @returns {object|null} the enrichment snapshot as Aegis needs it, or null when it adds nothing. */
export function compactSnapshot(snapshot, payload) {
  if (!snapshot) return null;
  const enrichment = { ...(snapshot.enrichment || {}) };
  if (Array.isArray(enrichment.invoices)) enrichment.invoices = enrichment.invoices.map(withoutBulk);
  // A live record that was merged into the payload would otherwise be sent twice.
  const live = enrichment.from_api;
  if (live && Object.entries(live).every(([k, v]) => isDeepStrictEqual(payload?.[k], v))) delete enrichment.from_api;
  return compactForModel({ ...snapshot, enrichment }) ?? null;
}
