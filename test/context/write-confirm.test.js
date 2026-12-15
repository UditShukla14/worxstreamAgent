import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isWriteTool, NO_APPROVAL_TOOLS, shouldConfirmWrites } from '../../src/nova/agents/pendingConfirm.js';

describe('write confirmation', () => {
  it('identifies write tools by name', () => {
    assert.equal(isWriteTool('create_invoice'), true);
    assert.equal(isWriteTool('list_invoices'), false);
    assert.equal(isWriteTool('update_customer'), true);
    assert.equal(isWriteTool('send_sms'), true);
    assert.equal(isWriteTool('draft_sms'), false);
    assert.equal(isWriteTool('send_object_email'), true);
  });

  it('shouldConfirmWrites respects config flag', () => {
    const prev = process.env.COWORKER_CONFIRM_WRITES;
    process.env.COWORKER_CONFIRM_WRITES = 'false';
    assert.equal(shouldConfirmWrites({}), false);
    process.env.COWORKER_CONFIRM_WRITES = prev;
  });
});

describe('writes without approval', () => {
  it('covers the everyday creates and updates', () => {
    for (const name of ['create_task', 'update_deal', 'create_customer', 'update_pipeline_stage', 'save_goal', 'create_product']) {
      assert.equal(NO_APPROVAL_TOOLS.has(name), true, name);
    }
  });

  it('covers sales and purchase documents', () => {
    for (const name of ['create_estimate', 'create_invoice', 'create_sales_order', 'create_purchase_order', 'create_bill', 'create_credit_memo']) {
      assert.equal(NO_APPROVAL_TOOLS.has(name), true, name);
    }
  });

  it('never covers deletes, sends or payments', () => {
    for (const name of NO_APPROVAL_TOOLS) assert.doesNotMatch(name, /delete|send|payment/);
  });
});
