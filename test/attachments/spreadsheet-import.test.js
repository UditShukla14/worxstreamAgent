import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { ATTACHMENT_LIMITS, attachmentTables, buildAttachments } from '../../src/nova/agents/attachments.js';
import { BULK_CHUNK, buildRows, coerceCell, pickTable, saveInChunks, saveRowsIndividually } from '../../src/mcp/tools/workspacesImport.js';

const book = (aoa) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa, { cellDates: true }), 'Data');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', cellDates: true }).toString('base64');
};

describe('spreadsheet parser', () => {
  it('shows a long sheet as a sample and keeps every row in a table', async () => {
    const rows = [['Name', 'Qty', 'Due'], ...Array.from({ length: 1000 }, (_, i) => [`Item ${i}`, i, new Date(Date.UTC(2026, 11, 15))])];
    const { blocks, tables } = await buildAttachments([{ name: 'big.xlsx', data: book(rows) }]);
    assert.equal(tables.length, 1);
    assert.equal(tables[0].rows.length, 1000);
    assert.deepEqual(tables[0].headers, ['Name', 'Qty', 'Due']);
    assert.equal(tables[0].rows[0][2], '2026-12-15');
    const text = blocks[0].text;
    assert.match(text, /1000 data rows/);
    assert.match(text, /workspaces_import_rows/);
    assert.ok(text.length < 3000, `model text is ${text.length} chars`);
    assert.ok(!text.includes('Item 999'));
  });

  it('keeps a short sheet in full for the model and still parses it', async () => {
    const { blocks, tables } = await buildAttachments([{ name: 'small.xlsx', data: book([['A', 'B'], ['x', 1], ['y', 2]]) }]);
    assert.match(blocks[0].text, /x,1/);
    assert.equal(tables[0].rows.length, 2);
  });

  it('parses csv into tables and dedupes headers', async () => {
    const csv = Buffer.from('a,a,\n1,2,3\n,,\n4,5,6\n').toString('base64');
    const { tables } = await buildAttachments([{ name: 'x.csv', data: csv }]);
    assert.deepEqual(tables[0].headers, ['a', 'a (2)', 'Column 3']);
    assert.equal(tables[0].rows.length, 2);
  });

  it('exposes the tables only inside the turn', async () => {
    assert.equal(attachmentTables.getStore(), undefined);
    const seen = await attachmentTables.run([{ file: 'f', sheet: 's', headers: [], rows: [] }], async () => attachmentTables.getStore().length);
    assert.equal(seen, 1);
    assert.equal(ATTACHMENT_LIMITS.sampleRows, 25);
  });
});

describe('import logic', () => {
  const columns = [
    { id: 'qty', name: 'Qty', type: 'number' },
    { id: 'st', name: 'Status', type: 'select', options: [{ id: 'o1', label: 'Open' }, { id: 'o2', label: 'Done' }] },
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'ok', name: 'Ok', type: 'checkbox' },
    { id: 'mail', name: 'Mail', type: 'email' },
  ];

  it('coerces cells to the column type and flags what does not fit', () => {
    assert.deepEqual(coerceCell(columns[0], '$1,200.50'), { value: 1200.5 });
    assert.deepEqual(coerceCell(columns[0], 'abc'), { bad: true });
    assert.deepEqual(coerceCell(columns[1], ' open '), { value: 'o1' });
    assert.deepEqual(coerceCell(columns[1], 'Nope'), { bad: true });
    assert.deepEqual(coerceCell(columns[2], '2026-02-30'), { bad: true });
    assert.deepEqual(coerceCell(columns[2], '2026-12-15'), { value: '2026-12-15' });
    assert.deepEqual(coerceCell(columns[3], 'Yes'), { value: true });
    assert.deepEqual(coerceCell(columns[4], 'bad'), { bad: true });
    assert.deepEqual(coerceCell(columns[0], ''), { empty: true });
  });

  it('maps headers to columns, skips empty rows and counts dropped cells', () => {
    const table = { headers: ['Task', 'Qty', 'State'], rows: [['A', 2, 'Open'], ['', '', ''], ['B', 'x', 'Zzz'], ['C', 3, '']] };
    const r = buildRows(table, columns, [{ header: 'task', columnId: 'name' }, { header: 'Qty', columnId: 'qty' }, { header: 'State', columnId: 'st' }]);
    assert.equal(r.skippedEmptyRows, 1);
    assert.deepEqual(r.rows.map((x) => x.title), ['A', 'B', 'C']);
    assert.deepEqual(r.rows[0].values, { qty: 2, st: 'o1' });
    assert.deepEqual(r.droppedCells, { Qty: 1, Status: 1 });
  });

  it('rejects a bad mapping with a message that names the choices', () => {
    const table = { headers: ['Task'], rows: [['A']] };
    assert.throws(() => buildRows(table, columns, [{ header: 'Nope', columnId: 'name' }]), /no column named "Nope"/);
    assert.throws(() => buildRows(table, columns, [{ header: 'Task', columnId: 'zzz' }]), /no column "zzz"/);
    assert.throws(() => buildRows(table, columns, [{ header: 'Task', columnId: 'qty' }]), /Map one header to "name"/);
  });

  it('picks the table by file name and sheet', () => {
    const tables = [{ file: 'A.xlsx', sheet: 'S1', rows: [] }, { file: 'A.xlsx', sheet: 'S2', rows: [[1]] }];
    assert.equal(pickTable(tables, 'a.xlsx').sheet, 'S2');
    assert.equal(pickTable(tables, 'a.xlsx', 's1').sheet, 'S1');
    assert.equal(pickTable(tables, 'b.xlsx'), null);
  });

  it('saves 1000 rows in 2 calls and stops at the first failed chunk', async () => {
    const rows = Array.from({ length: 1000 }, (_, i) => ({ title: `R${i}` }));
    const sizes = [];
    const ok = await saveInChunks(rows, async (c) => (sizes.push(c.length), { created: c.length }));
    assert.deepEqual(sizes, [BULK_CHUNK, BULK_CHUNK]);
    assert.equal(ok.imported, 1000);
    const many = Array.from({ length: 5 * BULK_CHUNK }, () => ({ title: 'x' }));
    let n = 0;
    const part = await saveInChunks(many, async (c) => { n += 1; if (n === 2) throw new Error('boom'); return { created: c.length }; });
    assert.equal(part.error, 'boom');
    assert.equal(part.imported, 2 * BULK_CHUNK); // first group of three: two saved, one failed; the next group never starts
  });

  it('saves one row at a time when asked, and reports the first error with the rows saved', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ title: `R${i}` }));
    assert.deepEqual(await saveRowsIndividually(rows, async () => ({})), { created: 25 });
    let n = 0;
    const r = await saveRowsIndividually(rows, async () => { n += 1; if (n === 3) throw new Error('nope'); return {}; });
    assert.equal(r.error, 'nope');
    assert.equal(r.created, 9); // the first group of ten: nine saved, one failed; no new group starts
    const chunked = await saveInChunks(rows, async (c) => saveRowsIndividually(c, async () => { throw new Error('x'); }));
    assert.equal(chunked.error, 'x');
    assert.equal(chunked.imported, 0);
  });
});
