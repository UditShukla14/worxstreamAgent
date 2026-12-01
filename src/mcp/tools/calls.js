/**
 * Calls tools — LiveKit voice-agent session reports (header Calls → `/calls`).
 * Source of truth: apps/web voiceAgentSessionReportService + Calls List page
 * (useCallListData / processFilters / quick+bulk update).
 *
 * Distinct from CRM `list_calls` (object-attached logs via /modules/get-calls).
 */

import { z } from 'zod';
import { registerTool } from '../server.js';
import { callWorxstreamAPI } from '../../services/httpClient.js';
import { getWorxstreamContext } from '../../config/index.js';
import { getMaxListPageSize } from '../../nova/agents/policies/listPolicies.js';

/** Default page size for list_call_sessions (runtime max is 100). */
const DEFAULT_CALLS_PAGE_SIZE = 100;

/** Compact JSON — pretty-print roughly doubles size and trips the tool-result char cap. */
function asText(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result) }] };
}

/**
 * Same shape as web `processFilters` for the Calls list:
 * - search lives under filter.search (min 3 chars), not a top-level body field
 * - date range uses started_at + BETWEEN + string[] (not created_at, not "from,to")
 */
function buildCallsListFilter({
  search,
  startedFrom,
  startedTo,
  status,
  outcome,
  assignedTo,
} = {}) {
  const filter = {};
  const trimmedSearch = search != null ? String(search).trim() : '';
  if (trimmedSearch.length >= 3) {
    filter.search = trimmedSearch;
  }

  const advance = [];

  const from = startedFrom ? String(startedFrom).trim() : '';
  const to = startedTo ? String(startedTo).trim() : '';
  if (from || to) {
    const start = from || to;
    const end = to || from;
    advance.push({
      db_attribute: 'started_at',
      operator: 'BETWEEN',
      value: [start, end],
    });
  }

  if (status != null && String(status).trim() !== '') {
    advance.push({
      db_attribute: 'status',
      operator: '=',
      value: String(status).trim(),
    });
  }

  if (outcome != null && String(outcome).trim() !== '') {
    advance.push({
      db_attribute: 'outcome',
      operator: '=',
      value: String(outcome).trim(),
    });
  }

  if (assignedTo != null && String(assignedTo).trim() !== '') {
    advance.push({
      db_attribute: 'assigned_to',
      operator: '=',
      value: String(assignedTo).trim(),
    });
  }

  if (advance.length > 0) filter.advance = advance;
  return Object.keys(filter).length > 0 ? filter : null;
}

/** Matches List.tsx quickUpdatePayloadValue */
function quickUpdatePayloadValue(dbAttribute, value) {
  if (dbAttribute === 'outcome') {
    const asString = String(value).trim();
    return /^\d+$/.test(asString) ? Number(asString) : asString;
  }
  const asNumber = Number(value);
  return Number.isFinite(asNumber) ? asNumber : value;
}

/**
 * Pass through the list API rows as-is (list already omits chatHistory /
 * sessionReport / quoteLead — those are on show only). Only enrich pagination.
 */
function attachListPagination(result, effectivePage, effectiveLimit) {
  if (!result?.success || !result?.data || typeof result.data !== 'object') return result;

  // callWorxstreamAPI → { success, data: axiosBody }
  // axiosBody → { success, message, data: { data: rows[], pagination } }
  const apiBody = result.data;
  const listPayload = apiBody?.data && typeof apiBody.data === 'object' ? apiBody.data : apiBody;
  const rows = Array.isArray(listPayload?.data) ? listPayload.data : [];
  const pagination = listPayload?.pagination && typeof listPayload.pagination === 'object'
    ? listPayload.pagination
    : null;
  const currentPage = pagination?.currentPage ?? effectivePage;
  const lastPage = pagination?.lastPage;
  const total = pagination?.total;
  const hasMore = Number.isFinite(currentPage) && Number.isFinite(lastPage)
    ? currentPage < lastPage
    : (Number.isFinite(total) ? rows.length < total : false);
  const nextPage = Number.isFinite(currentPage) && Number.isFinite(lastPage) && currentPage < lastPage
    ? currentPage + 1
    : null;

  const enriched = {
    ...listPayload,
    pagination: {
      ...(pagination || {}),
      returned: rows.length,
      has_more: Boolean(hasMore),
      next_page: nextPage,
    },
  };

  if (apiBody?.data && typeof apiBody.data === 'object' && !Array.isArray(apiBody.data)) {
    return { ...result, data: { ...apiBody, data: enriched } };
  }
  return { ...result, data: enriched };
}

export function registerCallsTools() {
  registerTool(
    'list_call_sessions',
    {
      title: 'List Call Sessions',
      description:
        'List voice-agent call sessions via /livekit/voice-agent/session-report/list (same as Calls /calls/list). Rows are already list-shaped (name, phone, email, status, outcome, assignedTo, summary, sentiment, tags, callRecordUrl, etc.) — no chatHistory/sessionReport/quoteLead (those are on get_call_session_details / show). Default/max limit 100. Date filters: started_from/started_to → filter.advance started_at BETWEEN [from,to]. Search (≥3 chars) → filter.search. Status/assigned_to from get_call_session_filters or get_app_filters; outcome from get_app_filters. Use pagination.has_more / next_page for more pages.',
      inputSchema: {
        search: z.string().optional().describe('Caller name, phone, email, etc. (≥3 chars; sent as filter.search like the Calls UI)'),
        status: z.union([z.string(), z.number()]).optional().describe('Status ID from get_call_session_filters or get_app_filters (Calls app)'),
        outcome: z.union([z.string(), z.number()]).optional().describe('Outcome ID from get_app_filters on the Calls app (initial-data has no outcome map)'),
        assigned_to: z.union([z.string(), z.number()]).optional().describe('Assignee id from get_call_session_filters.assignedTo or get_app_filters'),
        started_from: z.string().optional().describe('Call start date from YYYY-MM-DD (inclusive). Prefer over created_*.'),
        started_to: z.string().optional().describe('Call start date to YYYY-MM-DD (inclusive). For one day, set both from and to to that day.'),
        /** @deprecated Use started_from — still accepted, mapped to started_at filter */
        created_from: z.string().optional().describe('Alias for started_from (maps to started_at filter)'),
        /** @deprecated Use started_to */
        created_to: z.string().optional().describe('Alias for started_to (maps to started_at filter)'),
        app_id: z.number().optional().describe('Calls app ID when known (web list sends this, often 39)'),
        with_trashed: z.boolean().optional().describe('Include soft-deleted (default: false)'),
        page: z.number().optional().describe('Page number (default: 1)'),
        limit: z.number().optional().describe('Page size (default 100, max 100)'),
        sort: z.enum(['asc', 'desc']).optional().describe('Sort direction (default: desc)'),
        sort_by: z.string().optional().describe('Sort field (default: created_at, same as web service)'),
      },
    },
    async ({
      search,
      status,
      outcome,
      assigned_to,
      started_from,
      started_to,
      created_from,
      created_to,
      app_id,
      with_trashed = false,
      page = 1,
      limit = DEFAULT_CALLS_PAGE_SIZE,
      sort = 'desc',
      sort_by = 'created_at',
    } = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      const max = getMaxListPageSize();
      const effectiveLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_CALLS_PAGE_SIZE), max);
      const effectivePage = Math.max(1, Math.floor(Number(page) || 1));

      const from = (started_from || created_from || '').toString().trim();
      const to = (started_to || created_to || '').toString().trim();

      const data = {
        company_id: companyId,
        user_id: userId,
        pagination: true,
        page: effectivePage,
        limit: effectiveLimit,
        sort: sort || 'desc',
        sort_by: sort_by || 'created_at',
      };
      if (app_id != null) data.app_id = app_id;
      if (with_trashed) data.with_trashed = true;

      const filter = buildCallsListFilter({
        search,
        startedFrom: from,
        startedTo: to,
        status,
        outcome,
        assignedTo: assigned_to,
      });
      if (filter) data.filter = filter;

      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/livekit/voice-agent/session-report/list',
        data,
      });
      return asText(attachListPagination(result, effectivePage, effectiveLimit));
    }
  );

  registerTool(
    'get_call_session_details',
    {
      title: 'Get Call Session Details',
      description:
        'Get one Calls-page session by ID (same as /calls/view): summary, chatHistory, recording URLs (callRecordUrl/xdriveUrl), status, assignedTo, sentiment, outcome, quoteLead, sessionReport. Use after list_call_sessions when the user needs transcript or full detail.',
      inputSchema: {
        id: z.number().describe('Call session report ID (row id from list_call_sessions)'),
        with_trashed: z.boolean().optional().describe('Include soft-deleted (default: false)'),
      },
    },
    async ({ id, with_trashed = false }) => {
      const { companyId, userId } = getWorxstreamContext();
      const data = { company_id: companyId, user_id: userId, id };
      if (with_trashed) data.with_trashed = true;
      return asText(await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/livekit/voice-agent/session-report/show',
        data,
      }));
    }
  );

  registerTool(
    'get_call_session_filters',
    {
      title: 'Get Call Session Filters',
      description:
        'Load session-report initial-data: status id→label map and assignedTo list (same endpoint the Calls app uses for quick options). Does NOT include outcome options — for outcome (and the same status/assignee dropdowns the list page uses) call get_app_filters with the Calls app_id. Resolve IDs to labels before presenting or updating.',
      inputSchema: {},
    },
    async () => {
      const { companyId, userId } = getWorxstreamContext();
      return asText(await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/livekit/voice-agent/session-report/initial-data',
        data: { company_id: companyId, user_id: userId },
      }));
    }
  );

  registerTool(
    'update_call_session',
    {
      title: 'Update Call Session Field',
      description:
        'Quick-update one field on a Calls list/detail row (same as inline Mark As / Assign / Outcome): db_attribute status | assigned_to | outcome. Confirm first. Pass numeric IDs (status/assignee always numeric; outcome numeric when the option id is numeric). Resolve labels via get_call_session_filters and/or get_app_filters.',
      inputSchema: {
        id: z.number().describe('Call session report ID'),
        db_attribute: z.enum(['status', 'assigned_to', 'outcome']).describe('Field to update'),
        value: z.union([z.string(), z.number()]).describe('New value (status/outcome/assignee id)'),
      },
    },
    async ({ id, db_attribute, value }) => {
      const { companyId, userId } = getWorxstreamContext();
      return asText(await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/livekit/voice-agent/session-report/quick-update',
        data: {
          company_id: companyId,
          user_id: userId,
          id,
          db_attribute,
          value: quickUpdatePayloadValue(db_attribute, value),
        },
      }));
    }
  );

  registerTool(
    'bulk_update_call_sessions',
    {
      title: 'Bulk Update Call Sessions',
      description:
        'Bulk-update selected Calls list rows (same as Calls bulk action modal): set any of status, assigned_to, outcome, notes on many ids. Confirm with the user first. Resolve option IDs with get_app_filters (Calls app_id) or get_call_session_filters. Omit fields you are not changing.',
      inputSchema: {
        ids: z.array(z.number()).min(1).describe('Call session report IDs to update'),
        status: z.union([z.string(), z.number()]).optional().describe('Status ID'),
        assigned_to: z.number().optional().describe('Assignee user/team-member id'),
        outcome: z.union([z.string(), z.number()]).optional().describe('Outcome ID'),
        notes: z.string().optional().describe('Notes to apply to all selected calls'),
      },
    },
    async ({ ids, status, assigned_to, outcome, notes }) => {
      const { companyId, userId } = getWorxstreamContext();
      const data = {
        company_id: companyId,
        user_id: userId,
        ids,
      };
      if (status != null && String(status).trim() !== '') {
        data.status = quickUpdatePayloadValue('status', status);
      }
      if (assigned_to != null) data.assigned_to = Number(assigned_to);
      if (outcome != null && String(outcome).trim() !== '') {
        data.outcome = quickUpdatePayloadValue('outcome', outcome);
      }
      if (notes != null && String(notes).trim() !== '') data.notes = String(notes).trim();

      return asText(await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/livekit/voice-agent/session-report/bulk-update',
        data,
      }));
    }
  );

  registerTool(
    'delete_call_session',
    {
      title: 'Delete Call Session',
      description:
        'Soft-delete one Calls-page session (same as list Delete). Confirm with the user before deleting.',
      inputSchema: {
        id: z.number().describe('Call session report ID'),
      },
    },
    async ({ id }) => {
      const { companyId, userId } = getWorxstreamContext();
      return asText(await callWorxstreamAPI({
        method: 'DELETE',
        endpoint: '/livekit/voice-agent/session-report/soft-delete',
        data: { company_id: companyId, user_id: userId, id },
      }));
    }
  );
}
