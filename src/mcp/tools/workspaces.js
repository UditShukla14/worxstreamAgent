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
export async function callWorkspacesAPI({ method, path, query, body }) {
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
    return res.data;
  } catch (error) {
    const msg =
      error.response?.data?.error?.message ||
      error.response?.data?.message ||
      error.message ||
      'Workspaces request failed.';
    const err = new Error(msg);
    err.status = error.response?.status;
    err.data = error.response?.data;
    throw err;
  }
}

export function registerWorkspacesTools() {
  registerTool(
    'workspaces_search',
    {
      title: 'Search Workspaces',
      description: `${PREFIX}Search pages, databases and rows by text.${MODULE_NOTE}`,
      inputSchema: { query: z.string().describe('Search text') },
      capabilities: read('list'),
    },
    async ({ query }) => asText(await callWorkspacesAPI({ method: 'GET', path: '/api/workspaces/search', query: { q: query } })),
  );

  registerTool(
    'workspaces_get_page',
    {
      title: 'Get Workspaces Page',
      description: `${PREFIX}Get a page or row as Markdown (title lives on the item; body is Markdown).${MODULE_NOTE}`,
      inputSchema: { id: z.string().describe('Page or row id') },
      capabilities: read('get'),
    },
    async ({ id }) =>
      asText(await callWorkspacesAPI({ method: 'GET', path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown` })),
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
        await callWorkspacesAPI({
          method: 'PUT',
          path: `/api/workspaces/items/${encodeURIComponent(created.id)}/markdown`,
          body: { markdown, mode: 'replace', revision: created.revision ?? 0, force: true },
        });
      }
      return asText(created);
    },
  );

  registerTool(
    'workspaces_write_page',
    {
      title: 'Write Workspaces Page',
      description: `${PREFIX}Replace or append Markdown on a page. Prefer append when the page has images or files.${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page id'),
        markdown: z.string().describe('Markdown to write'),
        mode: z.enum(['replace', 'append']).describe('replace needs the current revision; append adds blocks'),
      },
      capabilities: write('update'),
    },
    async ({ id, markdown, mode }) => {
      let revision;
      if (mode === 'replace') {
        const cur = await callWorkspacesAPI({
          method: 'GET',
          path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown`,
        });
        revision = cur.revision;
      }
      return asText(
        await callWorkspacesAPI({
          method: 'PUT',
          path: `/api/workspaces/items/${encodeURIComponent(id)}/markdown`,
          body: { markdown, mode, ...(revision !== undefined ? { revision, force: true } : {}) },
        }),
      );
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
      description: `${PREFIX}Create a database from a template id, or an empty database (optional title/parentId). Prefer templates when possible.${MODULE_NOTE}`,
      inputSchema: {
        templateId: z.string().optional().describe('Template id from workspaces_list_templates'),
        title: z.string().optional().describe('Database title'),
        parentId: z.string().optional().describe('Parent page id'),
        columns: z.array(z.record(z.unknown())).optional().describe('Reserved; prefer templates'),
      },
      capabilities: write('create'),
    },
    async ({ templateId, title, parentId, columns: _columns } = {}) => {
      if (templateId) {
        return asText(
          await callWorkspacesAPI({
            method: 'POST',
            path: '/api/workspaces/databases/from-template',
            body: {
              templateId,
              ...(title ? { title } : {}),
              ...(parentId ? { parentId } : {}),
              withSampleRows: true,
            },
          }),
        );
      }
      return asText(
        await callWorkspacesAPI({
          method: 'POST',
          path: '/api/workspaces/items',
          body: { kind: 'database', ...(title ? { title } : {}), ...(parentId ? { parentId } : {}) },
        }),
      );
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
      description: `${PREFIX}List rows in a database, optionally filtered/sorted by a view id.${MODULE_NOTE}`,
      inputSchema: {
        databaseId: z.string().describe('Database id'),
        viewId: z.string().optional().describe('View id'),
      },
      capabilities: read('list'),
    },
    async ({ databaseId, viewId }) =>
      asText(
        await callWorkspacesAPI({
          method: 'GET',
          path: `/api/workspaces/databases/${encodeURIComponent(databaseId)}/rows`,
          query: viewId ? { viewId } : undefined,
        }),
      ),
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
      description: `${PREFIX}Grant a company member access to a page or database (full/edit/view). Rows follow their database.${MODULE_NOTE}`,
      inputSchema: {
        id: z.string().describe('Page or database id'),
        userId: z.number().describe('WorxStream user id'),
        role: z.enum(['full', 'edit', 'view']).describe('Access role'),
      },
      capabilities: write('update'),
    },
    async ({ id, userId, role }) => {
      const cur = await callWorkspacesAPI({
        method: 'GET',
        path: `/api/workspaces/items/${encodeURIComponent(id)}/share`,
      });
      const people = (cur.access?.people || []).filter((p) => p.userId !== userId);
      people.push({ userId, role });
      return asText(
        await callWorkspacesAPI({
          method: 'PUT',
          path: `/api/workspaces/items/${encodeURIComponent(id)}/share`,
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
        if (e.status === 400) {
          return asText(
            await callWorkspacesAPI({ method: 'POST', path: `/api/workspaces/rows/${encodeURIComponent(id)}/trash` }),
          );
        }
        throw e;
      }
    },
  );
}
