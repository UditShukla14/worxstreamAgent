/**
 * Estimates Tools - MCP Tool Definitions
 */

import { z } from 'zod';
import crypto from 'crypto';
import { registerTool } from '../server.js';
import { lineItemsSchema, buildDocumentLines } from './documentLines.js';
import { callWorxstreamAPI, normalizeFilter } from '../../services/httpClient.js';
import { config, getWorxstreamContext } from '../../config/index.js';
import { redisGet, redisSet } from '../../services/redisClient.js';
import { getRequestContext } from '../../request/requestContext.js';

function inputHash(obj) {
  const json = JSON.stringify(obj);
  return crypto.createHash('sha256').update(json).digest('hex').slice(0, 24);
}

export function registerEstimateTools() {

  const filterSchema = z.object({
    search: z.string().optional(),
    advance: z.array(z.object({
      db_attribute: z.string().describe('e.g. created_at'),
      operator: z.string().describe('e.g. BETWEEN, >=, <='),
      value: z.union([z.string(), z.number(), z.array(z.string())]).describe('For BETWEEN use [from_date, to_date] as YYYY-MM-DD'),
    })).optional().describe('Date range filters, e.g. [{ db_attribute: "issue_date", operator: "BETWEEN", value: ["2025-02-01","2025-02-28"] }]'),
  }).optional();

  // List estimates
  registerTool(
    'list_estimates',
    {
      title: 'List Estimates',
      description: 'List estimates. Can filter by customer_id, vendor_id, filter.search, and filter.advance for date ranges (created_at).',
      inputSchema: {
        customer_id: z.number().optional().describe('Customer ID'),
        vendor_id: z.number().optional().describe('Vendor ID'),
        limit: z.number().optional().describe('Number of results (default: 25)'),
        page: z.number().optional().describe('Page number (default: 1)'),
        filter: filterSchema.describe('Filter object, e.g. { "search": "term" }'),
      },
    },
    async ({ customer_id, vendor_id, limit = 25, page = 1, filter } = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      const filterObj = normalizeFilter(filter);
      const effectiveLimit = limit;
      const freshData = getRequestContext()?.freshData === true;

      const ttl = Number.isFinite(config.redis?.cacheTtlSeconds) ? config.redis.cacheTtlSeconds : 60;
      const cacheKey = `ws:cache:tool:list_estimates:${companyId}:${userId}:${inputHash({
        customer_id: customer_id ?? null,
        vendor_id: vendor_id ?? null,
        limit: effectiveLimit ?? 25,
        page: page ?? 1,
        filter: filterObj ?? {},
      })}`;

      const cached = !freshData && ttl > 0 ? await redisGet(cacheKey) : null;
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }] };
        } catch {
          // ignore cache parse failures
        }
      }

      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/master-objects/list',
        data: {
          companyId,
          userId,
          appName: 'estimate',
          customer_id,
          vendor_id,
          page: page ?? 1,
          limit: effectiveLimit ?? 25,
          filter: filterObj,
        },
      });

      if (!freshData && ttl > 0) {
        await redisSet(cacheKey, JSON.stringify(result), { ex: ttl });
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Get estimate details
  registerTool(
    'get_estimate_details',
    {
      title: 'Get Estimate Details',
      description: 'Get one estimate with its sections, line items, totals, customer and status. Requires the estimate ID; find it with list_estimates when the user gives a number or customer.',
      inputSchema: {
        id: z.number().describe('Estimate ID'),
      },
    },
    async ({ id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const freshData = getRequestContext()?.freshData === true;

      const ttl = Number.isFinite(config.redis?.cacheTtlSeconds) ? config.redis.cacheTtlSeconds : 60;
      const cacheKey = `ws:cache:entity:get_estimate_details:${companyId}:${id}`;
      const cached = !freshData && ttl > 0 ? await redisGet(cacheKey) : null;
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          return { content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }] };
        } catch {
          // ignore cache parse failures
        }
      }

      const result = await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/master-objects/show',
        data: {
          company_id: companyId,
          user_id: userId,
          id,
        },
      });

      if (!freshData && ttl > 0) {
        await redisSet(cacheKey, JSON.stringify(result), { ex: ttl });
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Create estimate
  registerTool(
    'create_estimate',
    {
      title: 'Create Estimate',
      description: 'Create an estimate as a Draft, prepared by the logged-in user, with its lines. Needs the customer, its billing and shipping address ids, issue date and at least one line (title, qty, sales_price). Totals are computed from the lines. Create it as soon as these are known.',
      inputSchema: {
        customer_name: z.string().optional().describe('Name shown in the on-screen preview. Not saved.'),
        custom_number: z.string().optional().describe('Custom estimate number'),
        customer_id: z.number().describe('Customer ID (300-series master id)'),
        contact_id: z.number().optional().describe('Customer contact ID, when the customer has one'),
        items: lineItemsSchema,
        job_name: z.string().optional().describe('Job name'),
        job_location: z.string().optional().describe('Job location'),
        issue_date: z.string().describe('Issue date (YYYY-MM-DD)'),
        valid_until_date: z.string().optional().describe('Valid until date (YYYY-MM-DD)'),
        currency: z.string().optional().describe('Currency code (default: USD)'),
        notes: z.string().optional().describe('Notes'),
        bill_to_address_id: z.number().optional().describe('Billing address ID of the customer (from list_addresses). Default: the customer\'s default billing address.'),
        ship_to_address_id: z.number().optional().describe('Shipping address ID of the customer (from list_addresses). Default: same as billing.'),
        prepared_by: z.string().optional().describe('Team member who prepared it. Default: the logged-in user, so leave it out.'),
        status_id: z.number().optional().describe('Status ID. Default 99 (Draft), so leave it out.'),
      },
    },
    async (input) => {
      const { companyId, userId } = getWorxstreamContext();
      const lines = buildDocumentLines(input.items);
      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/master-objects/store-estimate',
        data: {
          company_id: companyId,
          user_id: userId,
          app_name: 'estimate',
          custom_number: input.custom_number,
          contact_id: input.contact_id,
          customer_id: input.customer_id,
          job_name: input.job_name,
          job_location: input.job_location,
          issue_date: input.issue_date,
          valid_until_date: input.valid_until_date,
          sub_total: lines.subTotal,
          discount_total: lines.discountTotal,
          discount_source: '1',
          tax_after_discount: 1,
          object_tax_percentage: 0,
          object_tax_amount: lines.taxTotal,
          credit_card_tax_percentage: 0,
          grand_total: lines.grandTotal,
          gross_profit_total: 0,
          gross_profit_percentage: 0,
          currency: input.currency || 'USD',
          notes: input.notes,
          bill_to_address_id: input.bill_to_address_id,
          ship_to_address_id: input.ship_to_address_id ?? input.bill_to_address_id,
          prepared_by: input.prepared_by ?? String(userId),
          status_id: input.status_id ?? 99,
          sections: lines.sections,
        },
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );
}
