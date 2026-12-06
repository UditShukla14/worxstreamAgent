/**
 * Paginated conversation list for the AI side rail: newest first, a preview and message count per row.
 * The preview and count are computed in the database so whole conversations are not loaded for a list.
 */

import Conversation from '../models/Conversation.js';
import { parsePaging, paginationOf } from '../schedules/scheduleQueries.js';

const PREVIEW_LENGTH = 100;

/** First 100 characters of the first user message; "New conversation" when there is none. */
export function previewOf(firstUserMessage) {
  if (!firstUserMessage) return 'New conversation';
  const content = firstUserMessage.content;
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
  return text.substring(0, PREVIEW_LENGTH);
}

/** Conversations Nova opens for a scheduled run are named `schedule:<schedule>:<run>`. */
export function kindOf(conversationId) {
  return String(conversationId || '').startsWith('schedule:') ? 'scheduled' : 'chat';
}

export function toListItem(row) {
  return {
    conversation_id: row.conversation_id,
    kind: kindOf(row.conversation_id),
    preview: previewOf(row.first_user_message),
    created_at: row.created_at,
    updated_at: row.updated_at,
    message_count: row.message_count || 0,
  };
}

export async function listConversationsPage(tenant, query = {}) {
  // `limit` is the older name for the page size.
  const { page, pageSize, skip } = parsePaging(
    { page: query.page, page_size: query.page_size ?? query.pageSize ?? query.limit },
    { defaultSize: 30, maxSize: 100 },
  );
  const filter = { company_id: tenant.company_id, user_id: tenant.user_id };
  const messages = { $ifNull: ['$messages', []] };
  const [rows, total] = await Promise.all([
    Conversation.aggregate([
      { $match: filter },
      { $sort: { updated_at: -1, _id: -1 } },
      { $skip: skip },
      { $limit: pageSize },
      {
        $project: {
          _id: 0,
          conversation_id: 1,
          created_at: 1,
          updated_at: 1,
          message_count: { $size: messages },
          first_user_message: {
            $arrayElemAt: [{ $filter: { input: messages, as: 'm', cond: { $eq: ['$$m.role', 'user'] } } }, 0],
          },
        },
      },
    ]),
    Conversation.countDocuments(filter),
  ]);
  return { conversations: rows.map(toListItem), pagination: paginationOf(total, page, pageSize) };
}
