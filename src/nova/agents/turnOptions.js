/**
 * The two per-message choices next to the chat input: how hard Nova works (effort) and what shape the answer
 * takes (answer mode). The defaults, medium + chat, change nothing about a turn.
 */

import { getModelLimits } from '../../llm/modelLimits.js';

export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const ANSWER_MODES = Object.freeze(['chat', 'research', 'report']);

export const normalizeEffort = (value) => (EFFORT_LEVELS.includes(value) ? value : 'medium');
export const normalizeAnswerMode = (value) => (ANSWER_MODES.includes(value) ? value : 'chat');

/** Output budget for a high-effort reply: deeper thinking needs room next to the answer. */
const HIGH_EFFORT_MAX_TOKENS = 32_000;

/** Models that accept `output_config.effort`. Sonnet 4.5, Haiku 4.5 and older reject the request. */
const EFFORT_RE = /^claude-(?:opus-4-5|(?:sonnet|opus)-(?:4-[6-9]|[5-9](?:-\d+)?)|haiku-[5-9]|fable-|mythos-)/;

/**
 * @returns {'low'|'high'|'max'|null} the API effort to send; null = send nothing (the model's own default)
 */
export function apiEffortFor(modelId, effort) {
  const id = String(modelId || '').toLowerCase();
  if (effort !== 'low' && effort !== 'high') return null;
  if (!EFFORT_RE.test(id) || getModelLimits(id).capabilities?.effort === false) return null;
  if (effort === 'low') return 'low';
  return id.startsWith('claude-opus-4-5') ? 'high' : 'max'; // Opus 4.5 has no "max"
}

/** max_tokens for a streamed call at this effort: only high raises it, never above the model's cap. */
export function maxTokensForEffort(modelId, effort, configured) {
  if (effort !== 'high') return configured;
  return Math.max(configured, Math.min(HIGH_EFFORT_MAX_TOKENS, getModelLimits(modelId).maxOutput));
}

/**
 * What effort changes outside the model call.
 * @returns {{ skipPlan: boolean, maxContinueSlices: number|undefined }} undefined = the configured default
 */
export function turnSettingsFor(effort) {
  if (effort === 'low') return { skipPlan: true, maxContinueSlices: 1 };
  if (effort === 'high') return { skipPlan: false, maxContinueSlices: 5 };
  return { skipPlan: false, maxContinueSlices: undefined };
}

const LANGUAGE_RULE = 'Follow the Language rule in the system prompt.';

const SMALL_TALK_RULE = 'If the message is only a greeting, thanks or a short follow-up question, answer it normally. Do not use this structure.';

/** Per-turn instructions for an answer mode ('' for chat). The web UI lays the answer out by these headings. */
export function answerModePrompt(mode, { webSearch = false } = {}) {
  if (mode === 'research') {
    return [
      '[Answer mode: Research]',
      'The user wants a researched answer. Collect evidence before you conclude. Cross-check the claims that matter.',
      webSearch
        ? 'Use web_search for public information. Use the Worxstream tools for company data.'
        : 'Web search is not available. Use the Worxstream tools. Say where you need outside information.',
      'Write the final answer in Markdown with this structure:',
      '- Start with the answer in two or three sentences. Put no heading above it.',
      '- "## Key findings": a numbered list. Each finding is one claim and the evidence for it.',
      '- "## Company data used": the records or reports that you used, and the period. Omit this section if you used none.',
      '- "## Open questions": what you could not confirm. Omit it if there is nothing.',
      'Do not write a list of web sources. The app adds it under your answer.',
      SMALL_TALK_RULE,
      LANGUAGE_RULE,
    ].join('\n');
  }
  if (mode === 'report') {
    return [
      '[Answer mode: Report]',
      'The user wants a report to print or send to another person. The report must make sense without this conversation.',
      'Write the final answer in Markdown. Start directly with the title:',
      '- "# <report title>"',
      '- One line for the scope: period, filters and the date of the data.',
      '- "## Summary": the conclusions in a few sentences.',
      '- "## Key figures": a <stats> block, when there are headline numbers.',
      '- One "## <topic>" section for each part of the analysis. Add a table or chart where it helps.',
      '- "## Recommendations": specific next actions.',
      'Every number comes from a tool result. Do not end with an offer of more help.',
      SMALL_TALK_RULE,
      LANGUAGE_RULE,
    ].join('\n');
  }
  return '';
}
