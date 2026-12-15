/**
 * Parses an uploaded spreadsheet (or CSV/TSV) into structured tables plus a CSV text. Runs as a worker thread (see
 * attachments.js). The tables are what the bulk import tool reads, so the model never has to write the rows out.
 */

import { parentPort, workerData } from 'node:worker_threads';
import XLSX from 'xlsx';

const { data, maxChars, maxRows } = workerData;
const book = XLSX.read(Buffer.from(data), { type: 'buffer', cellDates: true, sheetRows: maxRows + 1 });

/** One cell as a plain value: numbers stay numbers, dates become YYYY-MM-DD, everything else is trimmed text. */
const plain = (v) => {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
  if (typeof v === 'number') return Number.isFinite(v) ? v : '';
  return v == null ? '' : String(v).trim();
};

const tables = [];
let text = '';
for (const name of book.SheetNames) {
  const sheet = book.Sheets[name];
  text += `## Sheet: ${name}\n${XLSX.utils.sheet_to_csv(sheet)}\n`;
  const grid = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' }).map((row) => row.map(plain));
  const first = grid.findIndex((row) => row.some((c) => c !== ''));
  if (first < 0) continue;
  const used = new Set();
  const headers = grid[first].map((h, i) => {
    let base = String(h) || `Column ${i + 1}`;
    for (let n = 2; used.has(base.toLowerCase()); n++) base = `${String(h) || `Column ${i + 1}`} (${n})`;
    used.add(base.toLowerCase());
    return base;
  });
  const rows = grid.slice(first + 1).filter((row) => row.some((c) => c !== ''));
  tables.push({ sheet: name, headers, rows: rows.map((row) => headers.map((_, i) => row[i] ?? '')), truncated: grid.length > maxRows });
}
// One character over the limit lets the caller see that the text was cut.
parentPort.postMessage({ text: text.slice(0, maxChars * 4 + 1), tables });
