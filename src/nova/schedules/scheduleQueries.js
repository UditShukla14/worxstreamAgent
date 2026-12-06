/**
 * Read-side queries for the schedule tab: a paginated, filterable schedule list with per-schedule stats,
 * paginated run history, and the header summary. Everything is scoped to one owner (company + user).
 */

import ScheduleDefinition from '../models/ScheduleDefinition.js';
import ScheduleRun from '../models/ScheduleRun.js';
import LlmUsageEvent from '../../analytics/models/LlmUsageEvent.js';
import { activeQuery, definitionToApi, runToApi, loadRunCharges } from './presenters.js';

const DAY_MS = 86_400_000;
const FAR_FUTURE = new Date('9999-01-01T00:00:00Z');
const EPOCH = new Date(0);
const RESULT_STATUSES = ['completed', 'partial', 'error'];

export const RUN_STATUSES = ['running', 'completed', 'error', 'partial', 'needs_input', 'skipped'];
export const LIST_STATUSES = ['all', 'active', 'paused', 'failing', 'needs_attention'];
export const LIST_SORTS = ['next_run', 'last_run', 'name', 'updated'];

export function parsePaging(query = {}, { defaultSize = 20, maxSize = 100 } = {}) {
  const page = Math.max(1, parseInt(String(query.page ?? '1'), 10) || 1);
  const pageSize = Math.min(maxSize, Math.max(1, parseInt(String(query.page_size ?? query.pageSize ?? defaultSize), 10) || defaultSize));
  return { page, pageSize, skip: (page - 1) * pageSize };
}

export function paginationOf(total, page, pageSize) {
  return { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const FAILING = { $or: [{ consecutive_failures: { $gt: 0 } }, { retry_count: { $gt: 0 } }] };

/** Mongo filter for the list. `kind: 'all'` lifts the kind restriction. */
export function buildListFilter(tenant, { kind = 'flow_recipe', q = '', status = 'all' } = {}) {
  const filter = { company_id: tenant.company_id, user_id: tenant.user_id };
  if (kind !== 'all') filter.kind = kind;
  const and = [];
  const text = String(q || '').trim().slice(0, 100);
  if (text) {
    const rx = { $regex: escapeRegex(text), $options: 'i' };
    and.push({ $or: [{ name: rx }, { description: rx }] });
  }
  if (status === 'active') filter.active = true;
  else if (status === 'paused') filter.active = false;
  else if (status === 'failing') {
    filter.active = true;
    and.push(FAILING);
  } else if (status === 'needs_attention') {
    and.push({ $or: [...FAILING.$or, { active: false, paused_reason: { $nin: ['', null] } }] });
  }
  if (and.length) filter.$and = and;
  return filter;
}

export function buildSort(sort = 'next_run', dir) {
  const key = LIST_SORTS.includes(sort) ? sort : 'next_run';
  const defaults = { next_run: 1, last_run: -1, name: 1, updated: -1 };
  const direction = dir === 'asc' ? 1 : dir === 'desc' ? -1 : defaults[key];
  const expr = {
    // Schedules with no next run (paused one-time/manual) sort last when ascending.
    next_run: { $ifNull: ['$next_run_at', direction === 1 ? FAR_FUTURE : EPOCH] },
    last_run: { $ifNull: ['$last_run_at', direction === 1 ? FAR_FUTURE : EPOCH] },
    name: { $toLower: { $ifNull: ['$name', ''] } },
    updated: '$updated_at',
  }[key];
  return { expr, direction };
}

const EMPTY_STATS = Object.freeze({ lastRun: null, runs7d: 0, successRate7d: null });

/** Last run and 7-day success rate for a page of schedules, in one aggregate. */
export async function loadScheduleStats(companyId, definitionIds, now = new Date()) {
  const stats = new Map();
  if (!definitionIds.length) return stats;
  const since = new Date(now.getTime() - 7 * DAY_MS);
  const inWindow = { $gte: ['$generated_at', since] };
  const rows = await ScheduleRun.aggregate([
    { $match: activeQuery({ company_id: String(companyId), definition_id: { $in: definitionIds } }) },
    { $sort: { generated_at: -1 } },
    { $group: {
      _id: '$definition_id',
      lastId: { $first: '$_id' },
      lastStatus: { $first: '$status' },
      lastAt: { $first: '$generated_at' },
      lastError: { $first: '$error_message' },
      counted: { $sum: { $cond: [{ $and: [inWindow, { $in: ['$status', RESULT_STATUSES] }] }, 1, 0] } },
      ok: { $sum: { $cond: [{ $and: [inWindow, { $eq: ['$status', 'completed'] }] }, 1, 0] } },
    } },
  ]);
  for (const row of rows) {
    stats.set(String(row._id), {
      lastRun: {
        id: String(row.lastId),
        status: row.lastStatus,
        at: row.lastAt ? new Date(row.lastAt).toISOString() : null,
        error: row.lastStatus === 'error' ? String(row.lastError || '').slice(0, 300) : '',
      },
      runs7d: row.counted,
      successRate7d: row.counted > 0 ? Math.round((row.ok / row.counted) * 1000) / 10 : null,
    });
  }
  return stats;
}

export async function listSchedulesPage(tenant, query = {}) {
  const { page, pageSize, skip } = parsePaging(query);
  const filter = activeQuery(buildListFilter(tenant, {
    kind: String(query.kind || 'flow_recipe'),
    q: query.q,
    status: LIST_STATUSES.includes(query.status) ? query.status : 'all',
  }));
  const { expr, direction } = buildSort(query.sort, query.dir);
  const [rows, total] = await Promise.all([
    ScheduleDefinition.aggregate([
      { $match: filter },
      { $addFields: { _sortKey: expr } },
      { $sort: { _sortKey: direction, _id: 1 } },
      { $skip: skip },
      { $limit: pageSize },
      { $project: { _sortKey: 0 } },
    ]),
    ScheduleDefinition.countDocuments(filter),
  ]);
  const stats = await loadScheduleStats(tenant.company_id, rows.map((r) => r._id));
  return {
    data: rows.map((row) => ({ ...definitionToApi(row), stats: stats.get(String(row._id)) || EMPTY_STATS })),
    pagination: paginationOf(total, page, pageSize),
  };
}

/** Paginated run history for one schedule, or for all of the owner's schedules when no id is given. */
export async function listRunsPage(tenant, { definitionId = null, query = {} } = {}) {
  const { page, pageSize, skip } = parsePaging(query, { defaultSize: 20, maxSize: 50 });
  const match = { company_id: String(tenant.company_id) };
  if (definitionId) {
    match.definition_id = definitionId;
  } else {
    const ids = await ScheduleDefinition.distinct('_id', activeQuery({ company_id: tenant.company_id, user_id: tenant.user_id }));
    match.definition_id = { $in: ids };
  }
  if (RUN_STATUSES.includes(query.status)) match.status = query.status;
  const filter = activeQuery(match);
  const [rows, total] = await Promise.all([
    ScheduleRun.find(filter).select('-rows -error_stack').sort({ generated_at: -1 }).skip(skip).limit(pageSize).lean(),
    ScheduleRun.countDocuments(filter),
  ]);
  const charges = await loadRunCharges(rows).catch(() => null);
  return { data: rows.map((row) => runToApi(row, charges)), pagination: paginationOf(total, page, pageSize) };
}

/** Header cards: counts, 7-day success rate, and what the owner's scheduled runs were charged. */
export async function scheduleSummary(tenant, now = new Date()) {
  const owner = activeQuery({ company_id: tenant.company_id, user_id: tenant.user_id, kind: 'flow_recipe' });
  const isFailing = { $or: [{ $gt: [{ $ifNull: ['$consecutive_failures', 0] }, 0] }, { $gt: [{ $ifNull: ['$retry_count', 0] }, 0] }] };
  const [counts] = await ScheduleDefinition.aggregate([
    { $match: owner },
    { $group: {
      _id: null,
      total: { $sum: 1 },
      active: { $sum: { $cond: ['$active', 1, 0] } },
      paused: { $sum: { $cond: ['$active', 0, 1] } },
      failing: { $sum: { $cond: [{ $and: ['$active', isFailing] }, 1, 0] } },
      needsAttention: { $sum: { $cond: [{ $or: [isFailing, { $and: [{ $not: ['$active'] }, { $gt: [{ $strLenCP: { $ifNull: ['$paused_reason', ''] } }, 0] }] }] }, 1, 0] } },
    } },
  ]);
  const ids = await ScheduleDefinition.distinct('_id', owner);
  const since7 = new Date(now.getTime() - 7 * DAY_MS);
  const since24 = new Date(now.getTime() - DAY_MS);
  const [runs] = ids.length
    ? await ScheduleRun.aggregate([
      { $match: activeQuery({ company_id: String(tenant.company_id), definition_id: { $in: ids }, generated_at: { $gte: since7 } }) },
      { $group: {
        _id: null,
        runs24h: { $sum: { $cond: [{ $and: [{ $gte: ['$generated_at', since24] }, { $ne: ['$status', 'skipped'] }] }, 1, 0] } },
        counted: { $sum: { $cond: [{ $in: ['$status', RESULT_STATUSES] }, 1, 0] } },
        ok: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
        needsInput: { $sum: { $cond: [{ $eq: ['$status', 'needs_input'] }, 1, 0] } },
        skipped: { $sum: { $cond: [{ $eq: ['$status', 'skipped'] }, 1, 0] } },
      } },
    ])
    : [];
  const [spend] = await LlmUsageEvent.aggregate([
    { $match: {
      company_id: String(tenant.company_id),
      user_id: String(tenant.user_id),
      conversation_id: { $regex: '^schedule:' },
      created_at: { $gte: since7 },
    } },
    { $group: { _id: null, charged: { $sum: { $ifNull: ['$billable_usd', '$cost_usd'] } } } },
  ]);
  const c = counts || {};
  const r = runs || {};
  return {
    schedules: { total: c.total || 0, active: c.active || 0, paused: c.paused || 0, failing: c.failing || 0, needsAttention: c.needsAttention || 0 },
    runs: {
      last24h: r.runs24h || 0,
      needsInput: r.needsInput || 0,
      skipped7d: r.skipped || 0,
      successRate7d: r.counted > 0 ? Math.round((r.ok / r.counted) * 1000) / 10 : null,
    },
    spend7dUsd: Math.round((spend?.charged || 0) * 1e4) / 1e4,
    generatedAt: now.toISOString(),
  };
}
