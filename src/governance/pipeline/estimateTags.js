/**
 * Business tags Aegis suggests for a new estimate, e.g. "ProductType: Accessories", "Vendor: Mitsubishi".
 * They are stored on the pipeline run and shown in Control Tower. Nothing is written to WorxStream.
 * A separate small call on the fast model, so the policy check prompt and its verdicts are unaffected.
 */
import { config, getWorxstreamContext } from '../../config/index.js';
import { createMessage } from '../../llm/anthropicClient.js';
import { arraySchema, completeReplyText, objectSchema, stringSchema, withJsonSchema } from '../../llm/structuredOutput.js';
import { callWorxstreamAPI } from '../../services/httpClient.js';
import { stripJsonCodeFence } from '../../utils/jsonFence.js';
import { AEGIS_AGENT_KEY } from '../agents/definitions.js';
import { governanceCreditBlock } from '../billing/access.js';
import { compactForModel } from './compactContext.js';
import { productIdsFromPayload } from './hydrate.js';
import { normalizeEventType } from './pipelineConfig.js';

export const TAG_CATEGORIES = Object.freeze(['ProductType', 'Vendor', 'CustomerType', 'JobType']);
const MAX_TAGS = 12;
const MAX_VALUE_CHARS = 60;
const MAX_PRODUCTS = 15;
const PRODUCT_FIELDS = ['title', 'name', 'type', 'brand', 'category', 'categoryName', 'subCategory', 'subCategoryName', 'vendor', 'vendorName', 'modelNumber', 'tags'];

const SYSTEM = `You tag a new sales estimate for business reporting.
Reply with ONLY a JSON object: {"tags": ["Category: Value"]}. No markdown, no prose.
Allowed categories:
- ProductType: the kind of product quoted (for example Accessories, Condenser, Air Handler)
- Vendor: the manufacturer or brand of a quoted product
- CustomerType: the customer's type as recorded
- JobType: the kind of work, only when the estimate says it
Rules:
- Use only facts in the data. Never guess a vendor or type from a number or an ID.
- Short values in Title Case. One tag per distinct value, at most ${MAX_TAGS}.
- If nothing can be tagged from the data, reply {"tags": []}.`;

const TAGS_SCHEMA = objectSchema({ tags: arraySchema(stringSchema) });

export const shouldTagEvent = (eventType) => normalizeEventType(eventType) === 'estimate.created';

/** @returns {string[]|null} clean "Category: Value" tags, or null when the reply is not the asked JSON */
export function parseTags(text) {
  let parsed;
  try {
    parsed = JSON.parse(stripJsonCodeFence(String(text || '')));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed?.tags)) return null;
  const tags = new Map();
  for (const raw of parsed.tags) {
    if (typeof raw !== 'string') continue;
    const split = raw.indexOf(':');
    const category = TAG_CATEGORIES.find((c) => c.toLowerCase() === raw.slice(0, split).trim().toLowerCase());
    const value = raw.slice(split + 1).replace(/\s+/g, ' ').trim();
    if (split < 0 || !category || !value || value.length > MAX_VALUE_CHARS) continue;
    const tag = `${category}: ${value}`;
    if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()].slice(0, MAX_TAGS);
}

/** Line items often carry only a product id; the product record holds its brand and category. */
async function lookupProduct(id) {
  const { companyId, userId } = getWorxstreamContext();
  const result = await callWorxstreamAPI({
    method: 'GET',
    endpoint: '/master/product/product-service-details',
    data: { company_id: companyId, user_id: userId, id },
  });
  if (!result || result.success === false) return null;
  let record = result.data ?? result;
  while (record?.data && !record.title && !record.name) record = record.data;
  return record;
}

async function productsFor(payload, lookup) {
  const records = await Promise.all(productIdsFromPayload(payload).slice(0, MAX_PRODUCTS).map(async (id) => {
    try {
      const record = await lookup(id);
      return record ? Object.fromEntries(PRODUCT_FIELDS.filter((f) => record[f] != null).map((f) => [f, record[f]])) : null;
    } catch {
      return null; // tag from the estimate alone
    }
  }));
  return records.filter(Boolean);
}

/**
 * @returns {Promise<{ status: 'generated'|'none'|'skipped'|'error', tags: string[], note: string, tokens: number }>} never throws
 */
export async function generateEstimateTags(
  { companyId, userId = '', payload },
  { create = createMessage, lookup = lookupProduct, check = governanceCreditBlock } = {},
) {
  const result = (status, tags = [], note = '', tokens = 0) => ({ status, tags, note, tokens });
  try {
    const blocked = await check(companyId);
    if (blocked) return result('skipped', [], blocked.message);

    const data = compactForModel({ estimate: payload, products: await productsFor(payload, lookup) }) ?? {};
    const response = await create(
      withJsonSchema(
        { model: config.anthropic.fastModel, max_tokens: 600, system: SYSTEM, messages: [{ role: 'user', content: JSON.stringify(data) }] },
        TAGS_SCHEMA,
      ),
      { companyId, userId: userId || 'governance', phase: 'governance', agentKey: AEGIS_AGENT_KEY },
    );
    const tokens = (response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0);
    const parsed = parseTags(completeReplyText(response));
    if (!parsed) return result('error', [], 'Aegis did not return tags that the system can read.', tokens);

    const existing = new Set((Array.isArray(payload?.tags) ? payload.tags : []).map((t) => String(t).trim().toLowerCase()));
    const tags = parsed.filter((t) => !existing.has(t.toLowerCase()));
    return tags.length ? result('generated', tags, '', tokens) : result('none', [], 'No new tags found in this estimate.', tokens);
  } catch (error) {
    console.error('❌ [Aegis] estimate tagging failed:', error?.message || error);
    return result('error', [], 'The system could not make the tags. Start the run again.');
  }
}
