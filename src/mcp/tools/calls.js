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

/** Default page size for list_call_sessions; the agent may pass any limit up to the runtime max (100). */
const DEFAULT_CALLS_PAGE_SIZE = 50;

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

/** callWorxstreamAPI result → FilterConfig[] (axios body { success, data: [...] }). */
function appFilterList(apiData) {
  const d = apiData?.data ?? apiData;
  return Array.isArray(d) ? d : [];
}

/** Same option → label mapping as web List.tsx filterSelectOptions (keyed by option id). */
export function filterOptionLabels(filter) {
  const out = {};
  const opts = filter?.options;
  if (Array.isArray(opts)) {
    for (const o of opts) {
      const label = o?.label || o?.title || o?.name || o?.email;
      if (o?.id != null && label) out[String(o.id)] = String(label);
    }
  } else if (opts && typeof opts === 'object') {
    for (const [k, v] of Object.entries(opts)) out[k] = String(v);
  }
  return out;
}

/** Server-side report limits: pages fetched in-process, never shown to the model. */
const REPORT_DEFAULT_PAGE_SIZE = 50;
const REPORT_MAX_CALLS = 3000; // overall cap, independent of page size
const REPORT_DEFAULT_ROWS = 50;
const REPORT_MAX_ROWS = 80; // keeps the result well under the tool-result char cap
const REPORT_SUMMARY_CHARS = 100;

function bump(map, key) {
  const k = key == null || String(key).trim() === '' ? 'unknown' : String(key).trim();
  map[k] = (map[k] || 0) + 1;
}

function sortedCounts(map) {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1])
    .map(([value, count]) => ({ value, count }));
}

/** Slim row for report output (list rows carry long summaries/tags). */
export function compactCallRow(row) {
  const assigned = row?.assignedTo;
  return {
    id: row?.id,
    startedAt: row?.startedAt ?? row?.createdAt ?? null,
    name: row?.name || row?.quoteLead?.name || null,
    phone: row?.phone || row?.callerNumber || null,
    direction: row?.direction ?? null,
    status: row?.status ?? null,
    outcome: row?.outcome ?? null,
    assignedTo: assigned && typeof assigned === 'object' ? (assigned.name ?? assigned.label ?? null) : (assigned ?? null),
    sentiment: row?.sentiment ?? null,
    durationSec: row?.durationMs != null ? Math.round(Number(row.durationMs) / 1000) : null,
    summary: row?.summary ? String(row.summary).replace(/\s+/g, ' ').trim().slice(0, REPORT_SUMMARY_CHARS) : null,
  };
}

/** Aggregate every fetched row (pure; unit-tested). */
export function summarizeCallRows(rows = []) {
  const byStatus = {};
  const byOutcome = {};
  const bySentiment = {};
  const byDirection = {};
  const byAssignee = {};
  const byDay = {};
  let durationMs = 0;
  let withDuration = 0;
  for (const r of rows) {
    bump(byStatus, r?.status);
    bump(byOutcome, r?.outcome);
    bump(bySentiment, r?.sentiment);
    bump(byDirection, r?.direction);
    const a = r?.assignedTo;
    bump(byAssignee, a && typeof a === 'object' ? (a.name ?? a.label) : a);
    const day = String(r?.startedAt ?? r?.createdAt ?? '').slice(0, 10);
    bump(byDay, /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : 'unknown');
    const d = Number(r?.durationMs);
    if (r?.durationMs != null && Number.isFinite(d)) {
      durationMs += d;
      withDuration += 1;
    }
  }
  return {
    total_calls: rows.length,
    total_duration_sec: Math.round(durationMs / 1000),
    avg_duration_sec: withDuration ? Math.round(durationMs / withDuration / 1000) : null,
    by_status: sortedCounts(byStatus),
    by_outcome: sortedCounts(byOutcome),
    by_sentiment: sortedCounts(bySentiment),
    by_direction: sortedCounts(byDirection),
    by_assignee: sortedCounts(byAssignee),
    by_day: Object.entries(byDay).sort((a, b) => a[0].localeCompare(b[0])).map(([date, count]) => ({ date, count })),
  };
}

export function registerCallsTools() {
  registerTool(
    'list_call_sessions',
    {
      title: 'List Call Sessions',
      description:
        'List voice-agent call sessions via /livekit/voice-agent/session-report/list (same as Calls /calls/list). Rows are already list-shaped (name, phone, email, status, outcome, assignedTo, summary, sentiment, tags, callRecordUrl, etc.) — no chatHistory/sessionReport/quoteLead (those are on get_call_session_details / show). Default limit 50 — pick `limit` to fit the ask (max 100). Date filters: started_from/started_to → filter.advance started_at BETWEEN [from,to]. Search (≥3 chars) → filter.search. Status/assigned_to from get_call_session_filters or get_app_filters; outcome from get_app_filters. Use pagination.has_more / next_page for more pages.',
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
        limit: z.number().optional().describe('Page size (default 50, max 100) — choose per request'),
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
    'get_call_sessions_report',
    {
      title: 'Call Sessions Report',
      description:
        'COMPLETE calls report for a date range in ONE call. Use this (not list_call_sessions) whenever the user asks for a calls report, summary, totals, breakdown or "calls for the last N days/weeks/month". The server pages through every call in the range and returns totals, avg/total duration, counts by status / outcome / sentiment / direction / assignee / day, plus the most recent calls as compact rows (summary trimmed). Pass app_id (Calls app; get_all_apps if unknown) and by_status/by_outcome come back with labels from the same app-filters API the Calls page uses; otherwise values are raw IDs — resolve them with get_app_filters. Check `complete` and `total_in_range`; if complete=false, say so. Dates YYYY-MM-DD inclusive.',
      inputSchema: {
        started_from: z.string().describe('Range start YYYY-MM-DD (inclusive)'),
        started_to: z.string().describe('Range end YYYY-MM-DD (inclusive)'),
        search: z.string().optional().describe('Caller name/phone/email (≥3 chars)'),
        status: z.union([z.string(), z.number()]).optional().describe('Status ID filter'),
        outcome: z.union([z.string(), z.number()]).optional().describe('Outcome ID filter'),
        assigned_to: z.union([z.string(), z.number()]).optional().describe('Assignee id filter'),
        app_id: z.number().optional().describe('Calls app ID — send it to get status/outcome labels (and filter like the web list)'),
        page_size: z.number().optional().describe('Rows per internal API page (default 50, max 100). Agent choice: smaller for narrow ranges, larger (up to 100) for big ranges to use fewer requests.'),
        rows_limit: z.number().optional().describe(`Compact recent rows to include (default ${REPORT_DEFAULT_ROWS}, max ${REPORT_MAX_ROWS}; 0 = aggregates only)`),
      },
    },
    async ({ started_from, started_to, search, status, outcome, assigned_to, app_id, page_size, rows_limit }) => {
      const { companyId, userId } = getWorxstreamContext();
      const pageSize = Math.min(Math.max(1, Math.floor(Number(page_size)) || REPORT_DEFAULT_PAGE_SIZE), getMaxListPageSize());
      const maxPages = Math.ceil(REPORT_MAX_CALLS / pageSize);
      const filter = buildCallsListFilter({
        search,
        startedFrom: started_from,
        startedTo: started_to,
        status,
        outcome,
        assignedTo: assigned_to,
      });

      const all = [];
      let totalInRange = null;
      let pagesFetched = 0;
      let lastPage = 1;
      for (let page = 1; page <= maxPages && page <= lastPage; page += 1) {
        const data = {
          company_id: companyId,
          user_id: userId,
          pagination: true,
          page,
          limit: pageSize,
          sort: 'desc',
          sort_by: 'created_at', // same default as the web getCallsList service
        };
        if (app_id != null) data.app_id = app_id;
        if (filter) data.filter = filter;

        const result = await callWorxstreamAPI({
          method: 'POST',
          endpoint: '/livekit/voice-agent/session-report/list',
          data,
        });
        if (!result?.success) {
          if (page === 1) return asText(result);
          break; // partial: report what we have, flagged incomplete below
        }
        const body = result.data;
        const payload = body?.data && typeof body.data === 'object' ? body.data : body;
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        all.push(...rows);
        pagesFetched += 1;
        const pg = payload?.pagination;
        if (Number.isFinite(Number(pg?.total))) totalInRange = Number(pg.total);
        if (Number.isFinite(Number(pg?.lastPage))) lastPage = Number(pg.lastPage);
        if (rows.length === 0) break;
      }

      // Labels from the same app-filters API the web Calls list uses (needs app_id).
      const summary = summarizeCallRows(all);
      if (app_id != null) {
        const af = await callWorxstreamAPI({
          method: 'GET',
          endpoint: '/master/config/app-filters-for-list',
          data: { company_id: companyId, user_id: userId, app_id },
        });
        const filters = af?.success ? appFilterList(af.data) : [];
        const withLabels = (list, ...attrs) => {
          const map = filterOptionLabels(filters.find((f) => attrs.includes(f?.dbAttribute)));
          return list.map((x) => (map[x.value] ? { ...x, label: map[x.value] } : x));
        };
        summary.by_status = withLabels(summary.by_status, 'status');
        summary.by_outcome = withLabels(summary.by_outcome, 'outcome', 'call_outcome');
      }

      const wanted = Number.isFinite(Number(rows_limit)) ? Number(rows_limit) : REPORT_DEFAULT_ROWS;
      const rowsLimit = Math.min(Math.max(0, Math.floor(wanted)), REPORT_MAX_ROWS);
      const total = totalInRange ?? all.length;
      return asText({
        success: true,
        range: { started_from, started_to },
        complete: all.length >= total,
        total_in_range: total,
        fetched: all.length,
        page_size: pageSize,
        pages_fetched: pagesFetched,
        summary,
        recent_calls: all.slice(0, rowsLimit).map(compactCallRow),
        recent_calls_shown: Math.min(rowsLimit, all.length),
      });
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
