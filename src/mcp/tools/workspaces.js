/**
 * Workspaces tools — notes, wiki pages and custom trackers (Mongo-backed Workspaces app).
 * Real tasks, projects, deals and stock live in WorxStream's own modules; use those tools instead.
 */

import axios from 'axios';
import { z } from 'zod';
import { registerTool } from '../server.js';
import { config, getWorxstreamApiToken, getWorxstreamContext } from '../../config/index.js';

const PREFIX = 'Workspaces (notes, wiki pages and custom trackers): ';
const MODULE_NOTE =
  " Real tasks, projects, deals and stock live in WorxStream's own modules and must use those tools instead.";

const asText = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] });
const read = (action) => ({ domain: 'workspaces', entity: 'workspaces', action, safety: 'read' });
const write = (action) => ({ domain: 'workspaces', entity: 'workspaces', action, safety: 'write' });

const MAX_TEXT = 20_000;
const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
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
          // Do not leave an empty page behind: it is moved to the trash (restorable).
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
      description: `${PREFIX}Replace or append Markdown on a page. Replace REQUIRES \`revision\` from workspaces_get_page. If the page has images or files, replace is refused: append instead, or set \`force: true\` only after the user has confirmed that those files may be removed.${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page id'),
        markdown: z.string().describe('Markdown to write'),
        mode: z.enum(['replace', 'append']).describe('replace needs the revision you read; append adds blocks'),
        revision: z.number().int().min(0).optional().describe('Revision returned by workspaces_get_page (required for replace)'),
        force: z.boolean().optional().describe('Allow replace to remove images/files. Only with explicit user confirmation.'),
      },
      capabilities: write('update'),
    },
    async ({ id, markdown, mode, revision, force }) => {
      if (mode === 'replace' && revision === undefined) {
        return asText({ ok: false, code: 'REVISION_REQUIRED', message: 'Replace needs the page revision. Call workspaces_get_page first and pass its revision.' });
      }
      try {
        return asText(
          await callWorkspacesAPI({
            method: 'PUT',
            path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown`,
            body: { markdown, mode, ...(mode === 'replace' ? { revision } : {}), ...(force === true ? { force: true } : {}) },
          }),
        );
      } catch (e) {
        if (e.code === 'WOULD_DROP_FILES') {
          return asText({ ok: false, code: e.code, message: 'The page has files or images that replace would remove. Append instead, or ask the user to confirm and then retry with force: true.' });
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
      description: `${PREFIX}List rows in a database, optionally filtered/sorted by a view id. Returns at most \`limit\` rows (default ${DEFAULT_ROWS}); use \`offset\` to read on.${MODULE_NOTE}`,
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

  registerTool(
    'workspaces_trash',
    {
      title: 'Trash Workspaces Item',
      description: `${PREFIX}Move a page, database or row to trash (restorable). Does not permanently delete.${MODULE_NOTE}`,
      inputSchema: { id: z.string().describe('Item id') },
      capabilities: write('update'),
    },
    async ({ id }) => {
      try {
        return asText(
          await callWorkspacesAPI({ method: 'POST', path: `/api/workspaces/items/${encodeURIComponent(id)}/trash` }),
        );
      } catch (e) {
        if (e.code === 'USE_ROWS_API') {
          return asText(
            await callWorkspacesAPI({ method: 'POST', path: `/api/workspaces/rows/${encodeURIComponent(id)}/trash` }),
          );
        }
        throw e;
      }
    },
  );
}
