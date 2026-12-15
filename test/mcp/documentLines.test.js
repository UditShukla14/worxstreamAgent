import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildDocumentLines } from '../../src/mcp/tools/documentLines.js';

describe('buildDocumentLines', () => {
  it('builds the page section shape and totals (tax after discount)', () => {
    const r = buildDocumentLines([
      { title: 'Unit', product_service_id: 5, qty: 2, sales_price: 1000, tax_rate: 7.75 },
      { title: 'Pad', sales_price: 100, discount_percentage: 10 },
    ]);
    assert.equal(r.subTotal, 2100);
    assert.equal(r.discountTotal, 10);
    assert.equal(r.taxTotal, 155);
    assert.equal(r.grandTotal, 2245);
    const [item1, item2] = r.sections[0].items;
    assert.equal(item1.product_service_id, 5);
    assert.equal(item1.qty, 2);
    assert.equal(item2.qty, 1);
    assert.equal('product_service_id' in item2, false);
    assert.equal(r.sections[0].section_total, 2090);
  });
});
