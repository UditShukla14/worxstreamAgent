/**
 * Tasks Tools - MCP Tool Definitions
 */

import { z } from 'zod';
import { registerTool } from '../server.js';
import { asText, mergeChanges, updateFields, writeToWorxstream } from './writeHelpers.js';
import { callWorxstreamAPI, normalizeFilter } from '../../services/httpClient.js';
import { getWorxstreamContext } from '../../config/index.js';

export function registerTaskTools() {
  const filterSchema = z.object({ search: z.string().optional() }).optional();

  // List tasks
  registerTool(
    'list_tasks',
    {
      title: 'List Tasks',
      description: 'List tasks. Can filter by object_name, object_id, app_id, and filter.search.',
      inputSchema: {
        object_name: z.string().optional().describe('Object name (optional)'),
        object_id: z.number().optional().describe('Object ID (optional)'),
        app_id: z.number().optional().describe('App ID (optional)'),
        limit: z.number().optional().describe('Number of results (default: 25)'),
        page: z.number().optional().describe('Page number (default: 1)'),
        filter: filterSchema.describe('Filter object, e.g. { "search": "term" }'),
      },
    },
    async ({ object_name, object_id, app_id, limit = 25, page = 1, filter } = {}) => {
      const { companyId, userId } = getWorxstreamContext();
      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/transaction/task/get-tasks',
        data: {
          companyId,
          userId,
          object_name: object_name || null,
          object_id: object_id || null,
          app_id: app_id || null,
          page: page ?? 1,
          limit: limit ?? 25,
          filter: normalizeFilter(filter),
        },
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Get task details
  registerTool(
    'get_task_details',
    {
      title: 'Get Task Details',
      description: 'Get one task with its assignee, due date, status and linked object. Requires the task ID; find it with list_tasks.',
      inputSchema: {
        id: z.number().describe('Task ID'),
      },
    },
    async ({ id }) => {
      const { companyId, userId } = getWorxstreamContext();
      const result = await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/transaction/task/get-task-details',
        data: {
          company_id: companyId,
          user_id: userId,
          id,
        },
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Create task
  registerTool(
    'create_task',
    {
      title: 'Create Task',
      description: 'Create a task, optionally linked to an object and assigned to a team member. This writes data: confirm title, assignee and due date with the user first.',
      inputSchema: {
        title: z.string().describe('Task title'),
        description: z.string().optional().describe('Task description'),
        issue_type: z.string().optional().describe('Issue type ID'),
        priority: z.string().optional().describe('Priority ID'),
        status: z.string().optional().describe('Status ID'),
        assign_to: z.number().optional().describe('Assign to user ID'),
        start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
        tags: z.array(z.string()).optional().describe('Tags'),
        object_name: z.string().optional().describe('Object name'),
        object_id: z.number().optional().describe('Object ID'),
        app_id: z.number().optional().describe('App ID'),
      },
    },
    async (input) => {
      const { companyId, userId } = getWorxstreamContext();
      const result = await callWorxstreamAPI({
        method: 'POST',
        endpoint: '/transaction/task/create-tasks',
        data: {
          company_id: companyId,
          user_id: userId,
          object_name: input.object_name || null,
          object_id: input.object_id || null,
          app_id: input.app_id || null,
          title: input.title,
          description: input.description || '',
          issue_type: input.issue_type || null,
          priority: input.priority || null,
          status: input.status || '1',
          assign_to: input.assign_to || null,
          start_date: input.start_date || null,
          end_date: input.end_date || null,
          tags: Array.isArray(input.tags) ? input.tags : [],
          is_active: true,
        },
      });

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }
  );

  // Update task
  registerTool(
    'update_task',
    {
      title: 'Update Task',
      description: 'Change fields on an existing task; only the fields passed are changed. Use for status, priority, assignee, dates, title or description. This writes data: confirm the task and the change with the user.',
      inputSchema: {
        id: z.number().describe('Task ID'),
        title: z.string().optional().describe('Task title'),
        description: z.string().optional().describe('Task description'),
        issue_type: z.string().optional().describe('Issue type ID'),
        priority: z.string().optional().describe('Priority ID'),
        status: z.string().optional().describe('Status ID'),
        assign_to: z.number().optional().describe('Assign to user ID'),
        start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
      },
    },
    async (input) => updateFields('/transaction/task/quick-update-task', input)
  );

  // Create subtask
  registerTool(
    'create_subtask',
    {
      title: 'Create Subtask',
      description: 'Create a subtask under an existing task. Find the parent with list_tasks. This writes data: confirm title and parent task with the user first.',
      inputSchema: {
        task_id: z.number().describe('Parent task ID'),
        title: z.string().describe('Subtask title'),
        description: z.string().optional().describe('Description'),
        priority: z.string().optional().describe('Priority ID'),
        status: z.string().optional().describe('Status ID (default "1")'),
        assign_to: z.number().optional().describe('Assign to user ID'),
        start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
      },
    },
    async (input) => asText(await writeToWorxstream('POST', '/transaction/task/create-sub-tasks', {
      status: '1',
      tags: [],
      is_active: true,
      ...input,
    }))
  );

  // Update subtask
  registerTool(
    'update_subtask',
    {
      title: 'Update Subtask',
      description: 'Change fields on an existing subtask; only the fields passed are changed. get_task_details on the parent task lists its subtasks. This writes data: confirm the change with the user.',
      inputSchema: {
        id: z.number().describe('Subtask ID'),
        task_id: z.number().describe('Parent task ID'),
        title: z.string().optional().describe('Subtask title'),
        description: z.string().optional().describe('Description'),
        priority: z.string().optional().describe('Priority ID'),
        status: z.string().optional().describe('Status ID'),
        assign_to: z.number().optional().describe('Assign to user ID'),
        start_date: z.string().optional().describe('Start date (YYYY-MM-DD)'),
        end_date: z.string().optional().describe('End date (YYYY-MM-DD)'),
      },
    },
    async ({ id, task_id, ...changes }) => {
      // The endpoint replaces the whole subtask, so start from what is saved now.
      const { companyId, userId } = getWorxstreamContext();
      const parent = await callWorxstreamAPI({
        method: 'GET',
        endpoint: '/transaction/task/get-task-details',
        data: { company_id: companyId, user_id: userId, id: task_id },
      });
      const task = parent.data?.data?.task ?? parent.data?.data;
      const saved = task?.subTasks?.find((sub) => Number(sub.id) === id);
      if (!saved) {
        return asText({ success: false, error: parent.error || `Subtask ${id} was not found on task ${task_id}.` });
      }

      const idOf = (value) => {
        const first = Array.isArray(value) ? value[0] : value;
        return (first && typeof first === 'object' ? first.id : first) ?? null;
      };
      const text = (value) => (value == null ? null : String(idOf(value)));
      const current = {
        title: saved.title,
        description: saved.description ?? '',
        priority: text(saved.priority),
        status: text(saved.status),
        assign_to: idOf(saved.assignTo),
        start_date: saved.startDate?.slice(0, 10) ?? null,
        end_date: saved.endDate?.slice(0, 10) ?? null,
        tags: saved.tags ?? [],
        is_active: saved.isActive ?? true,
      };

      return asText(await writeToWorxstream('PUT', '/transaction/task/update-sub-tasks', {
        id,
        task_id,
        ...mergeChanges(current, changes),
      }));
    }
  );
}
