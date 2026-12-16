/**
 * Workspaces tools — notes, wiki pages and custom trackers (Mongo-backed Workspaces app).
 * Real tasks, projects, deals and stock live in WorxStream's own modules; use those tools instead.
 */

import axios from 'axios';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { registerTool } from '../server.js';
import { attachmentTables } from '../../nova/agents/attachments.js';
import { buildRows, pickTable, saveInChunks, saveRowsIndividually } from './workspacesImport.js';
import { compareDatabases, forChat, reportRows } from './workspacesCompare.js';
import { reportProgress } from '../../nova/agents/toolProgress.js';
import { config, getWorxstreamApiToken, getWorxstreamContext } from '../../config/index.js';

const PREFIX = 'Workspaces (notes, wiki pages and custom trackers): ';
const MODULE_NOTE =
  " Real tasks, projects, deals and stock live in WorxStream's own modules and must use those tools instead.";

// No indentation: the model reads this, and the spaces cost time on every later step.
const asText = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
const read = (action) => ({ domain: 'workspaces', entity: 'workspaces', action, safety: 'read' });
const write = (action) => ({ domain: 'workspaces', entity: 'workspaces', action, safety: 'write' });

const MAX_TEXT = 20_000;
const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
/** The most rows one Workspaces database holds. */
const REPORT_ROWS_PER_DB = 20_000;
const MAX_COLUMNS = 30;
const COLUMN_TYPES = ['text', 'number', 'select', 'multi_select', 'status', 'date', 'person', 'checkbox', 'url', 'email', 'phone', 'files'];
const OPTION_TYPES = ['select', 'multi_select', 'status'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 39);

/** Validates the model's column specs into the server's column shape. Throws a clear message. */
export function normaliseColumns(input, existingIds = new Set(['name'])) {
  if (!Array.isArray(input) || !input.length) throw new Error('columns must be a non-empty list.');
  if (input.length > MAX_COLUMNS) throw new Error(`At most ${MAX_COLUMNS} columns can be added at once.`);
  const seen = new Set(existingIds);
  return input.map((raw, i) => {
    const c = raw && typeof raw === 'object' ? raw : {};
    const name = typeof c.name === 'string' ? c.name.trim() : '';
    if (!name || name.length > 100) throw new Error(`Column ${i + 1}: name is required (up to 100 characters).`);
    const type = c.type ?? 'text';
    if (!COLUMN_TYPES.includes(type)) throw new Error(`Column "${name}": type must be one of ${COLUMN_TYPES.join(', ')}.`);
    const id = c.id ?? (slug(name) || `col_${i + 1}`);
    if (!ID_RE.test(id)) throw new Error(`Column "${name}": id must match ${ID_RE}.`);
    if (seen.has(id)) throw new Error(`Column "${name}": the id "${id}" is already used.`);
    seen.add(id);
    const col = { id, name, type };
    if (OPTION_TYPES.includes(type)) {
      const optIds = new Set();
      const raw = Array.isArray(c.options) ? c.options : [];
      if (raw.length > 100) throw new Error(`Column "${name}": at most 100 options.`);
      col.options = raw.map((o, j) => {
        const label = typeof o === 'string' ? o : o?.label;
        if (typeof label !== 'string' || !label.trim() || label.trim().length > 100) throw new Error(`Column "${name}": every option needs a label of up to 100 characters.`);
        const color = (typeof o === 'object' && o?.color) || 'gray';
        if (typeof color !== 'string' || !color.trim() || color.length > 20) throw new Error(`Column "${name}": an option colour is at most 20 characters.`);
        const wanted = (typeof o === 'object' && o?.id) || slug(label) || `opt_${j + 1}`;
        if (typeof o === 'object' && o?.id && !ID_RE.test(wanted)) throw new Error(`Column "${name}": option id "${wanted}" must match ${ID_RE}.`);
        // De-duplicate with a numeric suffix, re-checking each candidate (and the 40-character cap) until it is free.
        let oid = wanted.slice(0, 40);
        for (let n = 2; optIds.has(oid); n++) {
          const suffix = `_${n}`;
          oid = `${wanted.slice(0, 40 - suffix.length)}${suffix}`;
        }
        optIds.add(oid);
        return { id: oid, label: label.trim(), color };
      });
    }
    return col;
  });
}

const clip = (text, offset = 0, limit = MAX_TEXT) => {
  const total = text.length;
  const slice = text.slice(offset, offset + limit);
  const truncated = offset + limit < total;
  return { text: slice, total, truncated };
};

/** Injectable for tests (same pattern as mailBackendClient). */
let http = axios;

/** @param {typeof axios | null} client */
export function setWorkspacesHttpClient(client) {
  http = client || axios;
}

/**
 * Call the Workspaces HTTP API with the request bearer and company.
 * @param {{ method: string, path: string, query?: object, body?: unknown }} opts
 */
export async function callWorkspacesAPI({ method, path, query, body, withHeaders = false }) {
  const base = (config.workspaces?.baseUrl || '').replace(/\/+$/, '');
  if (!base) {
    throw new Error('Workspaces API is not configured (set WORKSPACES_API_URL).');
  }
  const token = getWorxstreamApiToken();
  if (!token) throw new Error('Missing WorxStream API token for Workspaces.');
  const { companyId } = getWorxstreamContext();
  if (companyId == null || companyId === '') throw new Error('Missing company context for Workspaces.');

  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  try {
    const res = await http({
      method,
      url,
      params: query,
      data: body,
      timeout: 30_000,
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        'X-Company-Id': String(companyId),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    return withHeaders ? { data: res.data, headers: res.headers ?? {} } : res.data;
  } catch (error) {
    const status = error.response?.status;
    const code = error.response?.data?.error?.code;
    let msg;
    if (!error.response) {
      // Network failures can carry the internal host:port; the model gets a generic message.
      msg = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT' || /timeout/i.test(error.message || '')
        ? 'Workspaces did not answer in time. Try again shortly.'
        : 'Workspaces is not reachable right now.';
    } else {
      const base =
        error.response.data?.error?.message || error.response.data?.message || 'Workspaces request failed.';
      msg = `${base} (HTTP ${status}${code ? `, ${code}` : ''})`;
    }
    const err = new Error(msg);
    err.status = status;
    err.code = code;
    err.data = error.response?.data;
    throw err;
  }
}

/** "Fundraising Campaigns" gives "Fundraising Campaign". Returns null when the text has no plural-looking end. */
export function singularForm(query) {
  const q = String(query || '').trim();
  const singular = q.replace(/([A-Za-z]{3,})s$/, '$1');
  return singular !== q && !/ss$/i.test(q) ? singular : null;
}

/** Merge two search replies ({ results: [...] }) by item id. The first reply keeps its order. */
export function mergeSearchResults(first, second) {
  const a = Array.isArray(first?.results) ? first.results : null;
  const b = Array.isArray(second?.results) ? second.results : [];
  if (!a) return first;
  const seen = new Set(a.map((r) => r?.id));
  return { ...first, results: [...a, ...b.filter((r) => !seen.has(r?.id))] };
}

/** Saves many rows: bulk route in chunks, or one row per call on a server without it. Reports progress. */
async function saveRows(databaseId, rows, verb, startLabel) {
  const rowsPath = `/api/workspaces/databases/${encodeURIComponent(databaseId)}/rows`;
  reportProgress(startLabel);
  let done = 0;
  // An older Workspaces server has no bulk route (404): then each row is saved on its own, a few at a time.
  let bulkMissing = false;
  return saveInChunks(rows, async (chunk) => {
    let result;
    if (!bulkMissing) {
      try {
        result = await callWorkspacesAPI({ method: 'POST', path: `${rowsPath}/bulk`, body: { rows: chunk } });
      } catch (e) {
        if (e.status !== 404) throw e;
        bulkMissing = true;
      }
    }
    result ??= await saveRowsIndividually(chunk, (row) => callWorkspacesAPI({ method: 'POST', path: rowsPath, body: row }));
    done += result?.created ?? 0;
    reportProgress(`${verb} ${done} of ${rows.length} rows…`);
    return result;
  });
}

/** Every row of a database. The server answers 5000 at a time; an older server cannot read past the first 5000. */
async function readAllRows(item) {
  const path = `/api/workspaces/databases/${encodeURIComponent(item.id)}/rows`;
  const rows = [];
  for (;;) {
    const offset = rows.length;
    const res = await callWorkspacesAPI({ method: 'GET', path, query: offset ? { offset } : undefined });
    const page = Array.isArray(res?.rows) ? res.rows : [];
    // An older server ignores `offset` and sends the first rows again.
    if (offset && res?.offset !== offset) return { rows, incomplete: true };
    rows.push(...page);
    reportProgress(`Read ${rows.length} rows of "${item.title}"…`);
    if (res?.truncated !== true || !page.length) return { rows, incomplete: false };
  }
}

/** Reads both databases completely and compares them on the server. */
async function compareOnServer({ fromDatabaseId, toDatabaseId, key, columns }) {
  reportProgress('Opening both databases…');
  const open = async (id) => {
    const item = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(id)}` });
    if (!Array.isArray(item?.schema?.columns)) throw new Error(`"${id}" is not a database.`);
    return item;
  };
  const [a, b] = await Promise.all([open(fromDatabaseId), open(toDatabaseId)]);
  reportProgress(`Reading rows of "${a.title}" and "${b.title}"…`);
  const [ra, rb] = await Promise.all([readAllRows(a), readAllRows(b)]);
  reportProgress(`Matching ${ra.rows.length} rows with ${rb.rows.length} rows…`);
  const full = compareDatabases(
    { title: a.title, columns: a.schema.columns, rows: ra.rows },
    { title: b.title, columns: b.schema.columns, rows: rb.rows },
    { key, columns },
  );
  reportProgress(`Compared: ${full.rowsWithChanges} rows changed, ${full.onlyInFrom.length + full.onlyInTo.length} only in one.`);
  const cut = [ra.incomplete && a.title, rb.incomplete && b.title].filter(Boolean);
  const warning = cut.length
    ? `The Workspaces server must be updated to read past 5000 rows: only the first 5000 rows of ${cut.join(' and ')} were compared.`
    : undefined;
  return { full, parentId: b.parentId ?? a.parentId ?? undefined, warning };
}

const compareInput = {
  fromDatabaseId: z.string().describe('First database id (for example the older price list)'),
  toDatabaseId: z.string().describe('Second database id (for example the newer price list)'),
  key: z.string().optional().describe('Column name or id that identifies a row (default: the name column)'),
  columns: z.array(z.string()).optional().describe('Only compare these column names (default: every column both databases have)'),
};

export function registerWorkspacesTools() {
  registerTool(
    'workspaces_search',
    {
      title: 'Search Workspaces',
      description: `${PREFIX}Search pages, databases and rows by text. If the result says it is partial, older matches may be missing.${MODULE_NOTE}`,
      inputSchema: { query: z.string().describe('Search text') },
      capabilities: read('list'),
    },
    async ({ query }) => {
      const searchOnce = (q) => callWorkspacesAPI({
        method: 'GET',
        path: '/api/workspaces/search',
        query: { q },
        withHeaders: true,
      });
      let { data, headers } = await searchOnce(query);
      let partial = Boolean(headers['x-search-partial'] ?? headers['X-Search-Partial']);
      // The server matches the whole text as a substring, so "Campaigns" does not find "Campaign".
      // A name that ends in "s" is also searched in the singular form, and the results are merged by id.
      const singular = singularForm(query);
      if (singular) {
        const more = await searchOnce(singular);
        partial = partial || Boolean(more.headers['x-search-partial'] ?? more.headers['X-Search-Partial']);
        data = mergeSearchResults(data, more.data);
      }
      return asText({
        results: data,
        partial,
        ...(partial ? { note: 'Partial results: the search budget ran out, so older matches may be missing. Narrow the query.' } : {}),
      });
    },
  );

  registerTool(
    'workspaces_get_page',
    {
      title: 'Get Workspaces Page',
      description: `${PREFIX}Get a page or row as Markdown (title lives on the item). Returns the page's \`revision\`: pass it to workspaces_write_page when replacing. Long pages are cut at \`limit\` characters; use \`offset\` to read on.${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page or row id'),
        offset: z.number().int().min(0).optional().describe('Character offset to start from (default 0)'),
        limit: z.number().int().min(1).max(MAX_TEXT).optional().describe(`Characters to return (default and max ${MAX_TEXT})`),
      },
      capabilities: read('get'),
    },
    async ({ id, offset = 0, limit = MAX_TEXT }) => {
      const page = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown` });
      const { text, total, truncated } = clip(String(page.markdown ?? ''), offset, limit);
      return asText({
        markdown: text,
        revision: page.revision,
        totalChars: total,
        truncated,
        ...(truncated ? { note: `Truncated: ${total - offset - text.length} more characters. Call again with offset ${offset + text.length}.` } : {}),
      });
    },
  );

  registerTool(
    'workspaces_create_page',
    {
      title: 'Create Workspaces Page',
      description: `${PREFIX}Create a page, optionally with Markdown body and a parent page id.${MODULE_NOTE}`,
      inputSchema: {
        title: z.string().describe('Page title'),
        markdown: z.string().optional().describe('Initial Markdown body'),
        parentId: z.string().optional().describe('Parent page id'),
      },
      capabilities: write('create'),
    },
    async ({ title, markdown, parentId }) => {
      const created = await callWorkspacesAPI({
        method: 'POST',
        path: '/api/workspaces/items',
        body: { kind: 'page', title, ...(parentId ? { parentId } : {}) },
      });
      if (markdown) {
        try {
          const written = await callWorkspacesAPI({
            method: 'PUT',
            path: `/api/workspaces/items/${encodeURIComponent(created.id)}/markdown`,
            body: { markdown, mode: 'replace', revision: created.revision ?? 0 },
          });
          return asText({ ...created, revision: written.revision ?? created.revision });
        } catch (e) {
          // Internal cleanup, not a tool for the model: a page that Nova just made and could not fill is moved to the trash (restorable).
          await callWorkspacesAPI({ method: 'POST', path: `/api/workspaces/items/${encodeURIComponent(created.id)}/trash` }).catch(() => undefined);
          throw new Error(`The page was created but its content could not be written, so it was moved to the trash. ${e.message}`);
        }
      }
      return asText(created);
    },
  );

  registerTool(
    'workspaces_write_page',
    {
      title: 'Write Workspaces Page',
      description: `${PREFIX}Replace or append Markdown on a page. Replace REQUIRES \`revision\` from workspaces_get_page. If the page has images or files, replace is refused: use append instead.${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page id'),
        markdown: z.string().describe('Markdown to write'),
        mode: z.enum(['replace', 'append']).describe('replace needs the revision you read; append adds blocks'),
        revision: z.number().int().min(0).optional().describe('Revision returned by workspaces_get_page (required for replace)'),
      },
      capabilities: write('update'),
    },
    async ({ id, markdown, mode, revision }) => {
      if (mode === 'replace' && revision === undefined) {
        return asText({ ok: false, code: 'REVISION_REQUIRED', message: 'Replace needs the page revision. Call workspaces_get_page first and pass its revision.' });
      }
      try {
        return asText(
          await callWorkspacesAPI({
            method: 'PUT',
            path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown`,
            body: { markdown, mode, ...(mode === 'replace' ? { revision } : {}) },
          }),
        );
      } catch (e) {
        if (e.code === 'WOULD_DROP_FILES') {
          return asText({ ok: false, code: e.code, message: 'The page has files or images that replace would remove. Append instead.' });
        }
        if (e.code === 'REVISION_CONFLICT') {
          return asText({ ok: false, code: 'REVISION_CONFLICT', message: 'The page changed since you read it. Re-read it with workspaces_get_page and retry.' });
        }
        throw e;
      }
    },
  );

  registerTool(
    'workspaces_list_templates',
    {
      title: 'List Workspaces Templates',
      description: `${PREFIX}List the 20 built-in database templates (ids, columns, views).${MODULE_NOTE}`,
      inputSchema: {},
      capabilities: read('list'),
    },
    async () => asText(await callWorkspacesAPI({ method: 'GET', path: '/api/workspaces/templates' })),
  );

  registerTool(
    'workspaces_create_database',
    {
      title: 'Create Workspaces Database',
      description: `${PREFIX}Create a database from a template id, or an empty database (optional title/parentId), optionally adding columns (name, type, options). Prefer templates when possible. Sample rows are off unless withSampleRows is true.${MODULE_NOTE}`,
      inputSchema: {
        templateId: z.string().optional().describe('Template id from workspaces_list_templates'),
        title: z.string().optional().describe('Database title'),
        parentId: z.string().optional().describe('Parent page id'),
        columns: z
          .array(z.object({
            name: z.string(),
            type: z.string().optional().describe(`One of ${COLUMN_TYPES.join(', ')} (default text)`),
            options: z.array(z.union([z.string(), z.object({ label: z.string(), color: z.string().optional() })])).optional(),
          }))
          .optional()
          .describe(`Extra columns to add (at most ${MAX_COLUMNS}); the name column always exists`),
        withSampleRows: z.boolean().optional().describe('Add the template\'s sample rows (default false)'),
      },
      capabilities: write('create'),
    },
    async ({ templateId, title, parentId, columns, withSampleRows = false } = {}) => {
      const extra = columns?.length ? normaliseColumns(columns) : null; // validate before anything is created
      const created = templateId
        ? await callWorkspacesAPI({
            method: 'POST',
            path: '/api/workspaces/databases/from-template',
            body: { templateId, ...(title ? { title } : {}), ...(parentId ? { parentId } : {}), withSampleRows },
          })
        : await callWorkspacesAPI({
            method: 'POST',
            path: '/api/workspaces/items',
            body: { kind: 'database', ...(title ? { title } : {}), ...(parentId ? { parentId } : {}) },
          });
      if (!extra) return asText(created);
      try {
        const cur = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(created.id)}` });
        const existing = cur.schema?.columns ?? [];
        const ids = new Set(existing.map((c) => c.id));
        const clash = extra.find((c) => ids.has(c.id));
        if (clash) throw new Error(`Column "${clash.name}": the id "${clash.id}" already exists in this database.`);
        const updated = await callWorkspacesAPI({
          method: 'PATCH',
          path: `/api/workspaces/databases/${encodeURIComponent(created.id)}/schema`,
          body: { revision: cur.revision, columns: [...existing, ...extra] },
        });
        return asText(updated);
      } catch (e) {
        return asText({ ok: false, created: { id: created.id, title: created.title }, message: `The database was created, but adding the columns failed: ${e.message}` });
      }
    },
  );

  registerTool(
    'workspaces_get_database',
    {
      title: 'Get Workspaces Database',
      description: `${PREFIX}Get a database item including schema columns and views.${MODULE_NOTE}`,
      inputSchema: { id: z.string().describe('Database id') },
      capabilities: read('get'),
    },
    async ({ id }) => asText(await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(id)}` })),
  );

  registerTool(
    'workspaces_query_rows',
    {
      title: 'Query Workspaces Rows',
      description: `${PREFIX}List rows in a database, optionally filtered/sorted by a view id. Returns at most \`limit\` rows (default ${DEFAULT_ROWS}); use \`offset\` to read on. For a long database do NOT read page after page: to compare two databases use workspaces_compare_databases, and to count or total use the view filters.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        viewId: z.string().optional().describe('View id'),
        limit: z.number().int().min(1).max(MAX_ROWS).optional().describe(`Rows to return (default ${DEFAULT_ROWS}, max ${MAX_ROWS})`),
        offset: z.number().int().min(0).optional().describe('Rows to skip (default 0)'),
      },
      capabilities: read('list'),
    },
    async ({ databaseId, viewId, limit = DEFAULT_ROWS, offset = 0 }) => {
      const res = await callWorkspacesAPI({
        method: 'GET',
        path: `/api/workspaces/databases/${encodeURIComponent(databaseId)}/rows`,
        query: viewId ? { viewId } : undefined,
      });
      const all = Array.isArray(res?.rows) ? res.rows : [];
      const rows = all.slice(offset, offset + limit);
      const more = Math.max(all.length - offset - rows.length, 0);
      return asText({
        rows,
        total: all.length,
        ...(more ? { note: `Truncated: ${more} more rows. Call again with offset ${offset + rows.length}.` } : {}),
        ...(res?.truncated ? { serverTruncated: true, serverNote: 'The database has more rows than the server returns at once (first 5000 only).' } : {}),
        ...(res?.ignored?.length ? { ignored: res.ignored } : {}),
      });
    },
  );

  registerTool(
    'workspaces_compare_databases',
    {
      title: 'Compare Workspaces Databases',
      description: `${PREFIX}Compare two databases row by row ON THE SERVER, over every row: counts, the change per column, every difference and every unmatched key (when the lists are too long for chat you get examples and "complete": false). Use it to ANSWER a question about differences; to put a report in Workspaces use workspaces_save_comparison instead, never write the rows yourself. Never read both databases with workspaces_query_rows. Rows are matched by the key column (default: the name column); columns are matched by name.${MODULE_NOTE}`,
      inputSchema: compareInput,
      capabilities: read('list'),
    },
    async (input) => {
      try {
        const { full, warning } = await compareOnServer(input);
        return asText({ ok: true, ...forChat(full), ...(warning ? { warning } : {}) });
      } catch (e) {
        return asText({ ok: false, message: e.message });
      }
    },
  );

  registerTool(
    'workspaces_save_comparison',
    {
      title: 'Save Database Comparison Report',
      description: `${PREFIX}Compare two databases and SAVE the complete report as a new database (one row per difference and per unmatched key, no limit). Use it when the user asks to report, save or put the differences in a page. The server writes every row; you only get the counts, so answer with a short summary.${MODULE_NOTE}`,
      inputSchema: {
        ...compareInput,
        parentId: z.string().optional().describe('Page that gets the report database (default: the page that holds the second database)'),
        title: z.string().optional().describe('Report title'),
      },
      capabilities: write('create'),
    },
    async ({ parentId, title, ...input }) => {
      try {
        const { full, parentId: sharedParent, warning } = await compareOnServer(input);
        const { columns, rows } = reportRows(full);
        const counts = {
          matchedRows: full.matchedRows,
          rowsWithChanges: full.rowsWithChanges,
          onlyInFrom: full.onlyInFrom.length,
          onlyInTo: full.onlyInTo.length,
          perColumn: full.perColumn,
        };
        if (!rows.length) return asText({ ok: true, saved: 0, message: 'There are no differences, so no report was created.', ...counts });

        const baseTitle = title || `Comparison: ${full.from.database} vs ${full.to.database}`;
        const extra = normaliseColumns(columns);
        const reports = [];
        let saved = 0;
        // A database holds 20,000 rows, so a longer report continues in further databases.
        for (let at = 0, part = 1; at < rows.length; at += REPORT_ROWS_PER_DB, part += 1) {
          const name = rows.length > REPORT_ROWS_PER_DB ? `${baseTitle} (part ${part})` : baseTitle;
          reportProgress(`Creating report "${name}"…`);
          const parent = parentId ?? sharedParent;
          const created = await callWorkspacesAPI({
            method: 'POST',
            path: '/api/workspaces/items',
            body: { kind: 'database', title: name, ...(parent ? { parentId: parent } : {}) },
          });
          const path = `/api/workspaces/items/${encodeURIComponent(created.id)}`;
          const current = await callWorkspacesAPI({ method: 'GET', path });
          await callWorkspacesAPI({
            method: 'PATCH',
            path: `/api/workspaces/databases/${encodeURIComponent(created.id)}/schema`,
            body: { revision: current.revision, columns: [...(current.schema?.columns ?? []), ...extra] },
          });
          const idOf = new Map(extra.map((c) => [c.name, c.id]));
          const chunk = rows.slice(at, at + REPORT_ROWS_PER_DB).map((r) => ({
            title: r.title,
            values: Object.fromEntries(Object.entries(r.cells).filter(([, v]) => v !== undefined).map(([n, v]) => [idOf.get(n), v])),
          }));
          const result = await saveRows(created.id, chunk, 'Saved', `Writing ${chunk.length} report rows…`);
          saved += result.imported;
          reports.push({ id: created.id, title: name });
          if (result.error) {
            return asText({ ok: false, saved, of: rows.length, reports, message: result.error, ...counts });
          }
        }
        return asText({ ok: true, saved, of: rows.length, reports, ...counts, ...(warning ? { warning } : {}) });
      } catch (e) {
        return asText({ ok: false, message: e.message });
      }
    },
  );

  registerTool(
    'workspaces_create_row',
    {
      title: 'Create Workspaces Row',
      description: `${PREFIX}Create a row in a database with a title and cell values keyed by column id.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        title: z.string().describe('Row title (name column)'),
        values: z.record(z.unknown()).describe('Cell values by column id (do not send values.name)'),
      },
      capabilities: write('create'),
    },
    async ({ databaseId, title, values }) =>
      asText(
        await callWorkspacesAPI({
          method: 'POST',
          path: `/api/workspaces/databases/${encodeURIComponent(databaseId)}/rows`,
          body: { title, values },
        }),
      ),
  );

  registerTool(
    'workspaces_import_rows',
    {
      title: 'Import Spreadsheet Rows',
      description: `${PREFIX}Add ALL rows of an attached spreadsheet (xlsx, xls, csv, tsv) to a database in bulk. The rows are read from the file by the server: do not write them yourself. Create the database and its columns first (workspaces_create_database), then call this once per sheet with the mapping of sheet headers to column ids ("name" is the row title). Only works in the message that attached the file. Cells that do not fit their column are left empty and counted.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        file: z.string().describe('The attached file name'),
        sheet: z.string().optional().describe('Sheet name (default: the first sheet with rows)'),
        columns: z
          .array(z.object({
            header: z.string().describe('Header in the sheet'),
            columnId: z.string().describe('Column id in the database; "name" for the row title'),
          }))
          .min(1)
          .describe('Which sheet header goes to which database column'),
      },
      capabilities: write('create'),
    },
    async ({ databaseId, file, sheet, columns }) => {
      const table = pickTable(attachmentTables.getStore(), file, sheet);
      if (!table) {
        return asText({ ok: false, message: `No attached spreadsheet "${file}"${sheet ? ` with a sheet "${sheet}"` : ''} in this message. The file is only readable in the message that attached it; ask the user to attach it again.` });
      }
      const db = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(databaseId)}` });
      const schemaColumns = db?.schema?.columns;
      if (!Array.isArray(schemaColumns)) return asText({ ok: false, message: 'That id is not a database.' });
      let built;
      try {
        built = buildRows(table, schemaColumns, columns);
      } catch (e) {
        return asText({ ok: false, message: e.message });
      }
      if (!built.rows.length) return asText({ ok: false, message: 'The sheet has no rows to import.' });
      const saved = await saveRows(databaseId, built.rows, 'Imported', `Importing ${built.rows.length} rows from "${table.sheet}"…`);
      return asText({
        ok: !saved.error,
        imported: saved.imported,
        rowsInSheet: table.rows.length,
        skippedEmptyRows: built.skippedEmptyRows,
        cellsLeftEmpty: built.droppedCells,
        ...(table.truncated ? { note: 'The sheet is longer than the read limit; only the first rows were read.' } : {}),
        ...(saved.error ? { error: saved.error, message: `Saved ${saved.imported} rows, then stopped: ${saved.error}` } : {}),
      });
    },
  );

  registerTool(
    'workspaces_update_row',
    {
      title: 'Update Workspaces Row',
      description: `${PREFIX}Update a row title and/or cell values (revision is fetched first).${MODULE_NOTE}`,
      inputSchema: {
        rowId: z.string().describe('Row id'),
        title: z.string().optional(),
        values: z.record(z.unknown()).optional(),
      },
      capabilities: write('update'),
    },
    async ({ rowId, title, values }) => {
      const cur = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(rowId)}` });
      return asText(
        await callWorkspacesAPI({
          method: 'PATCH',
          path: `/api/workspaces/rows/${encodeURIComponent(rowId)}`,
          body: {
            revision: cur.revision,
            ...(title !== undefined ? { title } : {}),
            ...(values ? { values } : {}),
          },
        }),
      );
    },
  );

  // ── Schema: columns and views of an existing database ──────────────
  const loadSchema = async (databaseId) => {
    const cur = await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(databaseId)}` });
    if (cur?.kind !== 'database' || !cur.schema) throw new Error('This item is not a database.');
    return cur;
  };
  const saveSchema = async (databaseId, revision, patch) =>
    asText(await callWorkspacesAPI({
      method: 'PATCH',
      path: `/api/workspaces/databases/${encodeURIComponent(databaseId)}/schema`,
      body: { revision, ...patch },
    }));

  const optionInput = z.array(z.union([z.string(), z.object({ label: z.string(), color: z.string().optional() })]));
  const FILTER_OPS = ['is', 'is_not', 'contains', 'is_empty', 'is_not_empty', 'gt', 'lt', 'checked', 'unchecked'];
  const viewFields = {
    filters: z.array(z.object({
      column: z.string().describe('Column name or id'),
      op: z.enum(FILTER_OPS),
      value: z.union([z.string(), z.number(), z.boolean()]).optional().describe('For select/status columns give the option label. Dates: YYYY-MM-DD.'),
    })).optional().describe('Replaces the filters of the view'),
    sorts: z.array(z.object({ column: z.string(), dir: z.enum(['asc', 'desc']) })).optional().describe('Replaces the sorts of the view'),
    hiddenColumns: z.array(z.string()).optional().describe('Column names or ids to hide (replaces the list)'),
    groupBy: z.string().optional().describe('Select or status column to group by (board view)'),
    dateColumn: z.string().optional().describe('Date column (calendar view)'),
  };

  /** A column by id or by name (case-insensitive). Throws with the list of known columns. */
  const findColumn = (columns, ref) => {
    const r = String(ref ?? '').trim().toLowerCase();
    const col = columns.find((c) => c.id.toLowerCase() === r) || columns.find((c) => c.name.trim().toLowerCase() === r);
    if (!col) throw new Error(`No column "${ref}". Columns: ${columns.map((c) => c.name).join(', ')}.`);
    return col;
  };

  /** Option label or id to option id. Other values pass through. */
  const resolveFilterValue = (col, value) => {
    if (value === undefined) return undefined;
    if (OPTION_TYPES.includes(col.type)) {
      const opts = col.options ?? [];
      const hit = opts.find((o) => o.id === value) || opts.find((o) => o.label.trim().toLowerCase() === String(value).trim().toLowerCase());
      if (!hit) throw new Error(`Column "${col.name}" has no option "${value}". Options: ${opts.map((o) => o.label).join(', ') || '(none)'}.`);
      return hit.id;
    }
    if (col.type === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
    return value;
  };

  /** Applies the given view fields on top of `base`. Fields that are not given stay as they are. */
  const buildView = (spec, columns, base) => {
    const view = { ...base };
    if (spec.name !== undefined) view.name = String(spec.name).trim();
    if (spec.type !== undefined) view.type = spec.type;
    if (spec.filters) {
      view.filters = spec.filters.map((f) => {
        const col = findColumn(columns, f.column);
        const value = resolveFilterValue(col, f.value);
        return { columnId: col.id, op: f.op, ...(value !== undefined ? { value } : {}) };
      });
    }
    if (spec.sorts) view.sorts = spec.sorts.map((s) => ({ columnId: findColumn(columns, s.column).id, dir: s.dir }));
    if (spec.hiddenColumns) view.hiddenColumns = spec.hiddenColumns.map((h) => findColumn(columns, h).id);
    if (spec.groupBy) view.groupBy = findColumn(columns, spec.groupBy).id;
    if (spec.dateColumn) view.dateColumn = findColumn(columns, spec.dateColumn).id;
    return view;
  };

  registerTool(
    'workspaces_add_columns',
    {
      title: 'Add Columns To Workspaces Database',
      description: `${PREFIX}Add one or more columns to an EXISTING database (name, type, options for select/multi_select/status). Existing columns and rows are not changed. Use workspaces_create_database for a new database.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        columns: z
          .array(z.object({
            name: z.string(),
            type: z.string().optional().describe(`One of ${COLUMN_TYPES.join(', ')} (default text)`),
            options: optionInput.optional(),
          }))
          .describe(`Columns to add (at most ${MAX_COLUMNS})`),
      },
      capabilities: write('update'),
    },
    async ({ databaseId, columns }) => {
      const cur = await loadSchema(databaseId);
      const existing = cur.schema.columns;
      const extra = normaliseColumns(columns, new Set(existing.map((c) => c.id)));
      const names = new Set(existing.map((c) => c.name.trim().toLowerCase()));
      const dup = extra.find((c) => names.has(c.name.trim().toLowerCase()));
      if (dup) throw new Error(`The database already has a column named "${dup.name}". Use workspaces_update_column to change it.`);
      return saveSchema(databaseId, cur.revision, { columns: [...existing, ...extra] });
    },
  );

  registerTool(
    'workspaces_update_column',
    {
      title: 'Update Workspaces Column',
      description: `${PREFIX}Change one column of an existing database: rename it, add options to a select/multi_select/status column, rename options, or change its type. Changing the type REMOVES the values of that column from every row, so set confirmTypeChange only after the user said yes to that. You cannot delete columns.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        column: z.string().describe('Column name or id'),
        name: z.string().optional().describe('New column name'),
        addOptions: optionInput.optional().describe('Options to add (select, multi_select, status columns)'),
        renameOptions: z.array(z.object({ from: z.string(), to: z.string() })).optional().describe('Options to rename, by current label'),
        type: z.string().optional().describe(`New type, one of ${COLUMN_TYPES.join(', ')}. Removes the old values.`),
        confirmTypeChange: z.boolean().optional().describe('Set true only when the user agreed that the values of this column are removed'),
      },
      capabilities: write('update'),
    },
    async ({ databaseId, column, name, addOptions, renameOptions, type, confirmTypeChange }) => {
      const cur = await loadSchema(databaseId);
      const existing = cur.schema.columns;
      const col = findColumn(existing, column);
      let next = { ...col };
      if (type !== undefined && type !== col.type) {
        if (col.id === 'name') throw new Error('The name column must stay a text column.');
        if (confirmTypeChange !== true) {
          return asText({ ok: false, code: 'CONFIRM_TYPE_CHANGE', message: `Changing "${col.name}" from ${col.type} to ${type} removes its values from every row. Ask the user. If the user agrees, call again with confirmTypeChange: true.` });
        }
        const [typed] = normaliseColumns([{ id: col.id, name: col.name, type, options: addOptions }], new Set());
        next = typed;
      } else if (addOptions?.length) {
        if (!OPTION_TYPES.includes(col.type)) throw new Error(`Column "${col.name}" is ${col.type}; options only exist on ${OPTION_TYPES.join(', ')} columns.`);
        const have = new Set((col.options ?? []).map((o) => o.label.trim().toLowerCase()));
        const fresh = addOptions.filter((o) => !have.has((typeof o === 'string' ? o : o?.label ?? '').trim().toLowerCase()));
        const used = new Set((col.options ?? []).map((o) => o.id));
        const [withNew] = normaliseColumns([{ id: col.id, name: col.name, type: col.type, options: fresh }], new Set());
        // Ids of the new options must not collide with the options that exist.
        const added = (withNew.options ?? []).map((o) => {
          let oid = o.id;
          for (let n = 2; used.has(oid); n++) oid = `${o.id.slice(0, 36)}_${n}`;
          used.add(oid);
          return { ...o, id: oid };
        });
        next.options = [...(col.options ?? []), ...added];
      }
      if (renameOptions?.length) {
        if (!OPTION_TYPES.includes(next.type)) throw new Error(`Column "${col.name}" has no options.`);
        next.options = (next.options ?? []).map((o) => {
          const hit = renameOptions.find((r) => r.from.trim().toLowerCase() === o.label.trim().toLowerCase());
          if (!hit) return o;
          const label = hit.to.trim();
          if (!label || label.length > 100) throw new Error('An option label is 1 to 100 characters.');
          return { ...o, label };
        });
      }
      if (name !== undefined) {
        const n = name.trim();
        if (!n || n.length > 100) throw new Error('A column name is 1 to 100 characters.');
        next.name = n;
      }
      return saveSchema(databaseId, cur.revision, { columns: existing.map((c) => (c.id === col.id ? next : c)) });
    },
  );

  registerTool(
    'workspaces_create_view',
    {
      title: 'Create Workspaces View',
      description: `${PREFIX}Add a view (table, board, calendar or gallery) to an EXISTING database, with optional filters, sorts, hidden columns, groupBy and dateColumn. Example: a table view "Products" filtered by Row Type is Product.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        name: z.string().describe('View name'),
        type: z.enum(['table', 'board', 'calendar', 'gallery']).optional().describe('View type (default table)'),
        ...viewFields,
      },
      capabilities: write('create'),
    },
    async ({ databaseId, ...spec }) => {
      const cur = await loadSchema(databaseId);
      const { columns, views } = cur.schema;
      const view = buildView(
        { type: 'table', ...spec },
        columns,
        { id: randomUUID(), name: '', type: 'table', filters: [], sorts: [], hiddenColumns: [] },
      );
      return saveSchema(databaseId, cur.revision, { views: [...views, view] });
    },
  );

  registerTool(
    'workspaces_update_view',
    {
      title: 'Update Workspaces View',
      description: `${PREFIX}Change a view of an existing database: rename it, change its type, or replace its filters, sorts, hidden columns, groupBy or dateColumn. Fields that you do not send stay as they are. You cannot delete views.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        view: z.string().describe('View name or id'),
        name: z.string().optional().describe('New view name'),
        type: z.enum(['table', 'board', 'calendar', 'gallery']).optional(),
        ...viewFields,
      },
      capabilities: write('update'),
    },
    async ({ databaseId, view: ref, ...spec }) => {
      const cur = await loadSchema(databaseId);
      const { columns, views } = cur.schema;
      const r = String(ref).trim().toLowerCase();
      const target = views.find((v) => v.id.toLowerCase() === r) || views.find((v) => v.name.trim().toLowerCase() === r);
      if (!target) throw new Error(`No view "${ref}". Views: ${views.map((v) => v.name).join(', ')}.`);
      const next = buildView(spec, columns, target);
      return saveSchema(databaseId, cur.revision, { views: views.map((v) => (v.id === target.id ? next : v)) });
    },
  );

  registerTool(
    'workspaces_share',
    {
      title: 'Share Workspaces Item',
      description: `${PREFIX}Grant a company member access to a page or database (full/edit/view). Rows follow their database. A sub-page that follows its parent's sharing is not changed unless the user asked to stop it following (stopInheriting: true).${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page or database id'),
        userId: z.number().describe('WorxStream user id'),
        role: z.enum(['full', 'edit', 'view']).describe('Access role'),
        stopInheriting: z.boolean().optional().describe('Only when the user explicitly asked: stop following the parent and copy its current sharing'),
      },
      capabilities: write('update'),
    },
    async ({ id, userId, role, stopInheriting }) => {
      const sharePath = `/api/workspaces/items/${encodeURIComponent(id)}/share`;
      let cur = await callWorkspacesAPI({ method: 'GET', path: sharePath });
      if (cur.access?.inherit) {
        if (stopInheriting !== true) {
          return asText({ ok: false, code: 'INHERITING', message: "This item follows its parent's sharing, so it was not changed. Share the parent, or ask the user whether this item should stop following it and retry with stopInheriting: true." });
        }
        cur = await callWorkspacesAPI({ method: 'PUT', path: sharePath, body: { inherit: false } });
      }
      const people = (cur.access?.people || []).filter((p) => p.userId !== userId);
      people.push({ userId, role });
      return asText(
        await callWorkspacesAPI({
          method: 'PUT',
          path: sharePath,
          body: {
            inherit: false,
            people,
            general: cur.access?.general ?? 'invited',
            generalRole: cur.access?.generalRole ?? 'view',
          },
        }),
      );
    },
  );
}
