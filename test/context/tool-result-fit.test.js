import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

const { serializeToolResult } = await import('../../src/nova/agents/toolResultContent.js');

// Shaped like /master-objects/list: heavy nested records per row, pagination after the rows.
function invoiceList(count) {
  const person = { id: 7, name: 'Pat Example', email: 'pat@example.com', address: 'x'.repeat(600), meta: { a: 'y'.repeat(200) } };
  const rows = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    customNumber: `26-${3000 + i}`,
    grandTotal: 1000 + i,
    createdAt: '2026-12-01',
    notes: 'n'.repeat(500),
    deletedAt: null,
    status: { id: 1, label: 'Open', color: 'blue' },
    customer: { ...person, customerName: `Customer ${i}` },
    assignees: Array.from({ length: 5 }, () => person),
  }));
  return { success: true, data: { success: true, data: { data: rows, pagination: { total: 340, has_more: true, next_page: 2 } } } };
}

describe('oversized list results', () => {
  it('keeps every row and the pagination by condensing rows', () => {
    const input = invoiceList(25);
    const before = JSON.stringify(input);
    assert.ok(before.length > 30000);
    const text = serializeToolResult(input, 30000);
    assert.ok(text.length <= 30000);
    const out = JSON.parse(text);
    const rows = out.data.data.data;
    assert.equal(rows.length, 25);
    assert.equal(rows[24].customNumber, '26-3024');
    assert.equal(rows[24].grandTotal, 1024);
    assert.equal(rows[24].status.label, 'Open');
    assert.equal(rows[24].customer.customerName, 'Customer 24');
    assert.equal(out.data.data.pagination.total, 340);
    assert.equal(out.condensed.rows_shown, 25);
    assert.equal(JSON.stringify(input), before, 'input must not be mutated (UI uses the full payload)');
  });

  it('drops whole rows, never half a row, when condensing is not enough', () => {
    const text = serializeToolResult(invoiceList(100), 8000);
    assert.ok(text.length <= 8000);
    const out = JSON.parse(text);
    const rows = out.data.data.data;
    assert.ok(rows.length > 0 && rows.length < 100);
    assert.equal(rows.at(-1).grandTotal, 1000 + rows.length - 1);
    assert.equal(out.condensed.rows_shown, rows.length);
    assert.equal(out.condensed.rows_in_result, 100);
    assert.equal(out.data.data.pagination.total, 340);
  });

  it('leaves results that fit untouched', () => {
    const small = invoiceList(1);
    assert.equal(serializeToolResult(small, 30000), JSON.stringify(small));
  });
});
