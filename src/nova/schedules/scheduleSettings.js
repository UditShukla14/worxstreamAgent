/**
 * Per-schedule run settings (Phase 3): which model a schedule's runs use and how much one run may cost.
 */

import { config } from '../../config/index.js';
import { MODEL_CATALOG } from '../../analytics/modelPricing.js';

export const MIN_RUN_COST_USD = 0.05;

/** Model ids a schedule may pin (exact catalog ids only, so a typo cannot silently fall back to Sonnet rates). */
export function allowedScheduleModels() {
  return MODEL_CATALOG.map((m) => m.id);
}

/**
 * The most a schedule's own cap may be, in the dollars the company is charged:
 * the platform limit on provider cost, plus markup.
 */
export function maxAllowedRunCostUsd(markupRate = 0, platformCap = config.schedules.maxRunCostUsd) {
  return Math.round(platformCap * (1 + Math.max(0, markupRate)) * 100) / 100;
}

/**
 * @param {{ model?: string|null, max_run_cost_usd?: number|null }} input  undefined / '' / 0 / null mean "leave default"
 * @returns {string|null} an error message, or null
 */
export function validateRunSettings(input = {}, { markupRate = config.billing?.markupRate ?? 0 } = {}) {
  const model = input.model == null ? '' : String(input.model).trim();
  if (model && !allowedScheduleModels().includes(model)) {
    return `Unknown model "${model}". Allowed: ${allowedScheduleModels().join(', ')}`;
  }
  const cap = input.max_run_cost_usd;
  if (cap != null && Number(cap) !== 0) {
    const n = Number(cap);
    const max = maxAllowedRunCostUsd(markupRate);
    if (!Number.isFinite(n) || n < MIN_RUN_COST_USD) {
      return `max_run_cost_usd must be at least $${MIN_RUN_COST_USD} (use 0 to remove the cap)`;
    }
    if (n > max) return `max_run_cost_usd cannot exceed the platform limit of $${max} per run`;
  }
  return null;
}
