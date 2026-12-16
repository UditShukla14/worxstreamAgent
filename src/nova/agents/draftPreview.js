/**
 * Draft preview: the input of a "create document" tool is sent to the chat while the model writes it.
 */

export const DRAFT_TOOLS = new Set([
  'create_estimate',
  'create_invoice',
  'create_sales_order',
  'create_purchase_order',
  'create_bill',
  'create_credit_memo',
]);

export const draftPreviewEvent = (block, input) => ({ type: 'draft_preview', id: block.id, tool: block.name, input });

/** Takes the tool_use block as it grows and sends at most one preview per interval. */
export function createDraftPreviewEmitter(onEvent, { minIntervalMs = 200, now = Date.now } = {}) {
  let last = -Infinity;
  return (block) => {
    if (!DRAFT_TOOLS.has(block?.name) || now() - last < minIntervalMs) return;
    let input;
    try {
      input = block.input; // parsed from the partial JSON on read
    } catch {
      return; // eager input streaming does not validate the JSON
    }
    last = now();
    onEvent(draftPreviewEvent(block, input));
  };
}

/** The API can turn a create down with HTTP 200 and `success: false` in the body. That is a failure. */
export function createOutcome(toolName, result) {
  if (!DRAFT_TOOLS.has(toolName) || result?.data?.success !== false) return result;
  return { ...result, success: false, error: result.data.message || 'Failed' };
}

/** The record a create tool made, for the preview to link to. */
export function createdRecord(toolName, result) {
  if (!DRAFT_TOOLS.has(toolName) || !result?.success) return null;
  const row = result.data?.data;
  const id = Number(row?.id);
  if (!id) return null;
  return { id, ...(row.custom_number ? { number: String(row.custom_number) } : {}) };
}
