/**
 * Shared helpers for create/update tools.
 * Every request carries the signed-in user's company and user id; httpClient adds their token.
 */

import { callWorxstreamAPI } from '../../services/httpClient.js';
import { getWorxstreamContext } from '../../config/index.js';

export const asText = (result) => ({
  content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
});

export async function writeToWorxstream(method, endpoint, data) {
  const { companyId, userId } = getWorxstreamContext();
  return callWorxstreamAPI({
    method,
    endpoint,
    data: { company_id: companyId, user_id: userId, ...data },
  });
}

/**
 * Change only the given fields, one request each, through the backend's quick-update endpoint.
 * The full PUT endpoints expect the whole record, so a partial body can fail or blank fields.
 */
export async function updateFields(endpoint, { id, ...fields }) {
  const changes = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (changes.length === 0) {
    return asText({ success: false, error: 'Nothing to update: pass at least one field to change.' });
  }

  const updated = [];
  const failed = [];
  for (const [field, value] of changes) {
    const result = await writeToWorxstream('POST', endpoint, { id, db_attribute: field, value });
    if (result.success && result.data?.success !== false) updated.push(field);
    else failed.push({ field, error: result.error || result.data?.message || 'Update rejected' });
  }

  return asText({ success: failed.length === 0, id, updated, failed });
}

/** Overlay the defined values of `changes` on the current record (for full-replace PUT endpoints). */
export function mergeChanges(current, changes) {
  return {
    ...current,
    ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)),
  };
}
