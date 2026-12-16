/**
 * ask_user: lets Nova put choice questions to the user. This module holds the
 * tool definition, the input parsing and the reply to the call; the agent loop runs it.
 */

import { isCodeCall } from '../../llm/codeExecution.js';

export const ASK_USER_TOOL_NAME = 'ask_user';

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 6;

export function askUserTool() {
  return {
    name: ASK_USER_TOOL_NAME,
    description:
      'Ask the user to choose from options. You decide when: use it when you are not sure what the user wants, '
      + 'or need their input to continue. Ask before you repeat calls that make no progress or spend many tokens '
      + 'on a guess. Do not ask for a fact that a tool, the conversation or the open page gives. Show names, never IDs. '
      + 'Call this tool alone, with no other tool call in the same turn. '
      + 'Do not also write the question or the options in your text.',
    input_schema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_QUESTIONS,
          items: {
            type: 'object',
            properties: {
              question: { type: 'string' },
              multiSelect: { type: 'boolean', description: 'True when the user can pick more than one option.' },
              options: {
                type: 'array',
                minItems: MIN_OPTIONS,
                maxItems: MAX_OPTIONS,
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    description: { type: 'string', description: 'Short detail that tells options apart.' },
                  },
                  required: ['label'],
                },
              },
            },
            required: ['question', 'options'],
          },
        },
      },
      required: ['questions'],
    },
  };
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const inRange = (list, min, max) => Array.isArray(list) && list.length >= min && list.length <= max;

// The schema is only a hint to the model, so check the input again. Null means unusable.
export function parseQuestions(input) {
  if (!inRange(input?.questions, 1, MAX_QUESTIONS)) return null;

  const questions = input.questions.map((q) => {
    if (!text(q?.question) || !inRange(q.options, MIN_OPTIONS, MAX_OPTIONS)) return null;

    const options = q.options.map((o) => {
      if (!text(o?.label)) return null;
      const description = text(o.description);
      return { label: text(o.label), ...(description && { description }) };
    });
    if (options.includes(null)) return null;

    return { question: text(q.question), multiSelect: q.multiSelect === true, options };
  });

  return questions.includes(null) ? null : questions;
}

export function questionsAsText(questions) {
  const numbered = questions.length > 1;

  return questions
    .map((q, i) => {
      const options = q.options.map((o) => {
        const line = o.description ? `${o.label}: ${o.description}` : o.label;
        return `${numbered ? '   ' : ''}- ${line}`;
      });
      return [`${numbered ? `${i + 1}. ` : ''}**${q.question}**`, ...options].join('\n');
    })
    .join('\n\n');
}

/**
 * The ask_user call of one model reply, or null when there is none. No other tool of that reply runs,
 * and every tool_use gets a tool_result. `questions` is null when the input is unusable, so the model
 * carries on. A call made by code is not ours: the loop refuses it like any tool closed to code.
 */
export function handleAskUser(toolUseBlocks) {
  const asks = toolUseBlocks.filter((b) => b.name === ASK_USER_TOOL_NAME && !isCodeCall(b));
  if (!asks.length) return null;

  const asked = asks.find((b) => parseQuestions(b.input));
  const questions = asked ? parseQuestions(asked.input) : null;

  const toolResults = toolUseBlocks.map((b) => {
    const result = { type: 'tool_result', tool_use_id: b.id };
    if (b === asked) return { ...result, content: 'The questions were shown to the user. The answer comes in the next message.' };
    const content = asks.includes(b) && !asked
      ? `Bad input. Send 1 to ${MAX_QUESTIONS} questions, each with ${MIN_OPTIONS} to ${MAX_OPTIONS} labelled options.`
      : 'Not run: ask_user must be called alone. Call this tool again when you still need it.';
    return { ...result, content, is_error: true };
  });

  return { toolResults, questions, text: questions ? questionsAsText(questions) : '' };
}
