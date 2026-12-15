/**
 * Line items for estimate and invoice create tools.
 * Same shape the web Create page sends (apps/web Create.tsx transformSectionsToApiFormat):
 * one section with items (title, qty, sales_price, product_service_id, discount, tax).
 */

import { z } from 'zod';

export const lineItemsSchema = z.array(z.object({
  title: z.string().describe('Item name (from the product or System Finder result)'),
  product_service_id: z.number().optional().describe('Product or service ID when the item is in the catalog'),
  description: z.string().optional().describe('Item description'),
  qty: z.number().optional().describe('Quantity (default 1)'),
  sales_price: z.number().describe('Unit sales price (use the catalog price)'),
  discount_percentage: z.number().optional().describe('Line discount in percent (default 0)'),
  tax_rate: z.number().optional().describe('Tax rate in percent from the billing address (default 0)'),
})).min(1).describe('Document lines. At least one.');

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/**
 * @param {Array<{title:string,product_service_id?:number,description?:string,qty?:number,sales_price:number,discount_percentage?:number,tax_rate?:number}>} items
 * @param {string} [sectionName]
 */
export function buildDocumentLines(items, sectionName = 'section-1') {
  let subTotal = 0;
  let discountTotal = 0;
  let taxTotal = 0;
  const apiItems = items.map((item, itemOrder) => {
    const qty = Number(item.qty) > 0 ? Number(item.qty) : 1;
    const price = Number(item.sales_price) || 0;
    const discountPct = Number(item.discount_percentage) || 0;
    const taxRate = Number(item.tax_rate) || 0;
    const extended = qty * price;
    const discount = round2((extended * discountPct) / 100);
    const tax = round2(((extended - discount) * taxRate) / 100); // tax after discount, the page default
    subTotal += extended;
    discountTotal += discount;
    taxTotal += tax;
    return {
      section_order: 0,
      item_order: itemOrder,
      item_section_name: sectionName,
      title: item.title,
      description: item.description || '',
      agency_name: 'Custom',
      qty,
      sales_price: price,
      cost_per_item: 0,
      contract_cost: 0,
      discount_percentage: discountPct,
      discount: 0,
      tax_rate: taxRate,
      charge_tax: taxRate > 0,
      sales_tax_amt: tax,
      item_status: 'active',
      total: round2(extended - discount),
      ...(Number(item.product_service_id) > 0 ? { product_service_id: Number(item.product_service_id) } : {}),
    };
  });
  subTotal = round2(subTotal);
  discountTotal = round2(discountTotal);
  taxTotal = round2(taxTotal);
  const grandTotal = round2(subTotal - discountTotal + taxTotal);
  const sectionTotal = round2(subTotal - discountTotal);
  return {
    subTotal,
    discountTotal,
    taxTotal,
    grandTotal,
    sections: [{
      section_name: sectionName,
      section_order: 0,
      section_status: 'active',
      service_plan_section: false,
      optional: false,
      rejected: false,
      section_cost_total: 0,
      section_contract_total: 0,
      section_gross_profit_percentage: 0,
      section_gross_profit: 0,
      section_tax_amount: taxTotal,
      section_tax_total: taxTotal,
      section_total: sectionTotal,
      section_total_final: sectionTotal,
      section_notes: '',
      items: apiItems,
    }],
  };
}
