/**
 * Invoices Tools - MCP Tool Definitions
 */

import { z } from 'zod';
import { registerTool } from '../server.js';
import { lineItemsSchema, buildDocumentLines } from './documentLines.js';
import { callWorxstreamAPI, normalizeFilter } from '../../services/httpClient.js';
import { getWorxstreamContext } from '../../config/index.js';
import { getMaxListPageSize } from '../../nova/agents/policies/listPolicies.js';

export function registerInvoiceTools() {

  const filterSchema = z.object({
    search: z.string().optional(),
    advance: z.array(z.object({
      db_attribute: z.string().describe('e.g. created_date, created_at'),
      operator: z.string().describe('e.g. BETWEEN, >=, <='),
      value: z.union([z.string(), z.number(), z.array(z.string())]).describe('For BETWEEN use [from_date, to_date] as YYYY-MM-DD'),
    })).optional().describe('Date range filters, e.g. [{ db_attribute: "created_date", operator: "BETWEEN", value: ["2025-02-01","2025-02-28"] }]'),
  }).optional();

  // List invoices — single page only (never bulk-fetch; protects model context)
  registerTool(
    'list_invoices',
    {
      title: 'List Invoices',
      description: 'List invoices one page at a time (page default 1, limit default 25, capped by the runtime); pagination.has_more and pagination.next_page say whether another page exists, and pagination.total is the total for the filters passed. filter.search is free text (invoice number, customer name), not a status; narrow by date range in filter.advance and apply status to the rows shown. To count or total invoices by status, use generate_invoice_report with status_id (codes from get_report_filters) and read its totals instead of paging this list.',
      inputSchema: {
        customer_id: z.number().optional().describe('Customer ID'),
        vendor_id: z.number().optional().describe('Vendor ID'),
        limit: z.number().optional().describe('Page size (default 25, max enforced by runtime)'),
        page: z.number().optional().describe('Page number (default: 1). Use next_page from prior response for more.'),
        filter: filterSchema.describe('Filter object. search: text only (invoice #, customer name). advance: date ranges. Do NOT put status (paid/draft) in search.'),
      },
    },
    async ({ customer_id, vendor_id, limit = 25, page = 1, filter } = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      const normalized = normalizeFilter(filter);
      const max = getMaxListPageSize();
      const effectiveLimit = Math.min(Math.max(1, Number(limit) || 25), max);
      const effectivePage = Math.max(1, Math.floor(Number(page) || 1));

      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/master-objects/list',
        data: {
          companyId,
          userId,
          appName: 'invoice',
          customer_id,
          vendor_id,
          page: effectivePage,
          limit: effectiveLimit,
          filter: normalized,
        },
      });

      if (result?.success && result?.data && typeof result.data === 'object') {
        const payload = result.data;
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        const pagination = payload?.pagination && typeof payload.pagination === 'object' ? payload.pagination : null;
        const currentPage = pagination?.currentPage ?? effectivePage;
        const lastPage = pagination?.lastPage;
        const total = pagination?.total;
        const hasMore = Number.isFinite(currentPage) && Number.isFinite(lastPage)
          ? currentPage < lastPage
          : (Number.isFinite(total) ? rows.length < total : false);
        const nextPage = Number.isFinite(currentPage) && Number.isFinite(lastPage) && currentPage < lastPage
          ? currentPage + 1
          : null;

        result.data = {
          ...payload,
          pagination: {
            ...(pagination || {}),
            returned: rows.length,
            has_more: Boolean(hasMore),
            next_page: nextPage,
          },
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Get invoice details
  registerTool(
    'get_invoice_details',
    {
      title: 'Get Invoice Details',
      description: 'Get one invoice with its line items, totals, balance and status. Requires the invoice ID; find it with list_invoices when the user gives a number or customer. For counts or totals across many invoices use generate_invoice_report instead.',
      inputSchema: {
        id: z.number().describe('Invoice ID'),
      },
    },
    async ({ id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const result = await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/master-objects/show',
        data: {
          company_id: companyId,
          user_id: userId,
          id,
        },
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Create invoice
  registerTool(
    'create_invoice',
    {
      title: 'Create Invoice',
      description: 'Create an invoice as a Draft, prepared by the logged-in user, with its lines. Needs the customer, its billing and shipping address ids, issue date and at least one line (title, qty, sales_price). Totals are computed from the lines. Create it as soon as these are known.',
      inputSchema: {
        customer_name: z.string().optional().describe('Name shown in the on-screen preview. Not saved.'),
        custom_number: z.string().optional().describe('Custom invoice number'),
        customer_id: z.number().describe('Customer ID (300-series master id)'),
        contact_id: z.number().optional().describe('Customer contact ID, when the customer has one'),
        items: lineItemsSchema,
        job_name: z.string().optional().describe('Job name'),
        issue_date: z.string().describe('Issue date (YYYY-MM-DD)'),
        due_date: z.string().optional().describe('Due date (YYYY-MM-DD)'),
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
        endpoint: '/master-objects/store-invoice',
        data: {
          company_id: companyId,
          user_id: userId,
          app_name: 'invoice',
          custom_number: input.custom_number,
          contact_id: input.contact_id,
          customer_id: input.customer_id,
          job_name: input.job_name,
          issue_date: input.issue_date,
          due_date: input.due_date,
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
