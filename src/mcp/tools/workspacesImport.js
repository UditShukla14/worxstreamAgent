/**
 * Spreadsheet rows into a Workspaces database, in bulk. The parsed tables come from the attached file (attachments.js),
 * so the model never writes the rows out. Cells that do not fit their column are left empty and counted, never guessed.
 */

export const BULK_CHUNK = 500;
const PARALLEL_CHUNKS = 3;
/** Single-row inserts at the same time, when the Workspaces server has no bulk route. */
const PARALLEL_ROWS = 10;

const norm = (s) => String(s ?? '').trim().toLowerCase();
const pad = (n) => String(n).padStart(2, '0');

/** The table for a file name (and sheet). Without a sheet name, the first sheet that has rows. */
export function pickTable(tables, file, sheet) {
  const mine = (tables || []).filter((t) => norm(t.file) === norm(file));
  if (!mine.length) return null;
  if (sheet) return mine.find((t) => norm(t.sheet) === norm(sheet)) ?? null;
  return mine.find((t) => t.rows.length > 0) ?? mine[0];
}

/**
 * One cell for one column. Returns `{ value }`, `{ empty: true }` (nothing to store) or `{ bad: true }` (does not fit).
 * @param {{ type: string, options?: Array<{ id: string, label: string }> }} column
 */
export function coerceCell(column, raw) {
  if (raw === '' || raw == null) return { empty: true };
  const text = String(raw).trim();
  if (!text) return { empty: true };
  switch (column.type) {
    case 'text': return { value: text.slice(0, 2000) };
    case 'number': {
      if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw } : { bad: true };
      const n = Number(text.replace(/[$€£,%\s]/g, ''));
      return text && Number.isFinite(n) ? { value: n } : { bad: true };
    }
    case 'checkbox':
      if (typeof raw === 'boolean') return { value: raw };
      if (/^(true|yes|y|1|x|checked)$/i.test(text)) return { value: true };
      if (/^(false|no|n|0|unchecked)$/i.test(text)) return { value: false };
      return { bad: true };
    case 'date': {
      if (/^\d{4}-\d\d-\d\d/.test(text)) {
        const day = text.slice(0, 10);
        return new Date(day).toString() !== 'Invalid Date' && new Date(day).toISOString().slice(0, 10) === day ? { value: day } : { bad: true };
      }
      const d = new Date(text);
      return Number.isNaN(d.getTime()) ? { bad: true } : { value: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` };
    }
    case 'select':
    case 'status': {
      const opt = (column.options || []).find((o) => norm(o.label) === norm(text));
      return opt ? { value: opt.id } : { bad: true };
    }
    case 'multi_select': {
      const ids = [];
      for (const part of text.split(/[,;]/)) {
        const opt = (column.options || []).find((o) => norm(o.label) === norm(part));
        if (opt && !ids.includes(opt.id)) ids.push(opt.id);
      }
      return ids.length ? { value: ids } : { bad: true };
    }
    case 'url': return /^https?:\/\/\S+$/i.test(text) ? { value: text } : { bad: true };
    case 'email': return /^[^\s@]+@[^\s@]+$/.test(text) ? { value: text } : { bad: true };
    case 'phone': return /^[0-9+()\-.\s#*xX]+$/.test(text) && text.length <= 40 ? { value: text } : { bad: true };
    default: return { bad: true }; // person, files: cannot be filled from text
  }
}

/**
 * @param {{ headers: string[], rows: Array<Array<string|number>> }} table
 * @param {Array<{ id: string, name: string, type: string, options?: object[] }>} columns the database's columns
 * @param {Array<{ header: string, columnId: string }>} mapping `columnId` "name" is the row title
 * @returns {{ rows: Array<{ title: string, values: object }>, skippedEmptyRows: number, droppedCells: Record<string, number> }}
 */
export function buildRows(table, columns, mapping) {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const headerIndex = new Map(table.headers.map((h, i) => [norm(h), i]));
  const plan = [];
  const usedColumns = new Set();
  for (const m of mapping) {
    const index = headerIndex.get(norm(m.header));
    if (index === undefined) throw new Error(`The sheet has no column named "${m.header}". Its columns are: ${table.headers.join(', ')}.`);
    if (usedColumns.has(m.columnId)) throw new Error(`Two headers are mapped to the column "${m.columnId}".`);
    usedColumns.add(m.columnId);
    if (m.columnId === 'name') plan.push({ index, title: true });
    else {
      const column = byId.get(m.columnId);
      if (!column) throw new Error(`The database has no column "${m.columnId}". Its columns are: ${columns.map((c) => c.id).join(', ')}.`);
      plan.push({ index, column });
    }
  }
  if (!plan.some((p) => p.title)) throw new Error('Map one header to "name": it becomes the row title.');

  const rows = [];
  const droppedCells = {};
  let skippedEmptyRows = 0;
  for (const row of table.rows) {
    let title = '';
    const values = {};
    for (const p of plan) {
      const raw = row[p.index];
      if (p.title) {
        title = String(raw ?? '').trim().slice(0, 300);
        continue;
      }
      const r = coerceCell(p.column, raw);
      if (r.value !== undefined) values[p.column.id] = r.value;
      else if (r.bad) droppedCells[p.column.name || p.column.id] = (droppedCells[p.column.name || p.column.id] || 0) + 1;
    }
    if (!title && !Object.keys(values).length) {
      skippedEmptyRows += 1;
      continue;
    }
    rows.push({ title: title || 'Untitled', values });
  }
  return { rows, skippedEmptyRows, droppedCells };
}

/**
 * Saves the rows in chunks of BULK_CHUNK, a few chunks at a time. A failed chunk stops the import and says how many
 * rows were saved before it (the server adds a chunk all or nothing).
 * @param {(chunk: object[]) => Promise<{ created?: number }>} saveChunk
 */
export async function saveInChunks(rows, saveChunk) {
  const chunks = [];
  for (let i = 0; i < rows.length; i += BULK_CHUNK) chunks.push(rows.slice(i, i + BULK_CHUNK));
  let imported = 0;
  for (let i = 0; i < chunks.length; i += PARALLEL_CHUNKS) {
    const group = chunks.slice(i, i + PARALLEL_CHUNKS);
    const results = await Promise.allSettled(group.map((c) => saveChunk(c)));
    for (const [j, r] of results.entries()) {
      if (r.status === 'fulfilled') imported += r.value?.created ?? group[j].length;
    }
    const failed = results.find((r) => r.status === 'rejected' || r.value?.error);
    if (failed) return { imported, error: failed.reason?.message || failed.value?.error || 'A chunk could not be saved.' };
  }
  return { imported };
}

/**
 * One row per call, PARALLEL_ROWS at a time. Used when the server has no bulk route. Never throws: it returns how many
 * rows were saved and the first error, and stops starting new rows after an error.
 * @param {(row: object) => Promise<unknown>} saveRow
 */
export async function saveRowsIndividually(rows, saveRow) {
  let created = 0;
  let error;
  for (let i = 0; i < rows.length && !error; i += PARALLEL_ROWS) {
    const results = await Promise.allSettled(rows.slice(i, i + PARALLEL_ROWS).map((row) => saveRow(row)));
    for (const r of results) {
      if (r.status === 'fulfilled') created += 1;
      else error ??= r.reason?.message || 'A row could not be saved.';
    }
  }
  return error ? { created, error } : { created };
}
