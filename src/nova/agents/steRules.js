/**
 * The single source of the language rule for Nova: ASD-STE100 style (Simplified Technical English).
 * This is a style rule only. It is not a certified document.
 * COWORKER_SHARED_RULES appends STE_RULES once, so it reaches every agent prompt.
 * Other prompts that make user text (formatter, summary, general chat, planner) use steRulesFor().
 */

export const STE_RULES = `
## Language: Simplified Technical English (ASD-STE100)
Write all text for the user in this style.
- Use short sentences. Procedures: 20 words or fewer. Other text: 25 words or fewer.
- Write one idea in each sentence. Write one topic in each paragraph.
- Use the active voice. Use the simple present tense. Use the simple past or future only when you must.
- Use simple words. Use the same word for the same thing. Use: use (not utilize), start (not initiate), make sure (not ensure), show (not display), need (not require), help (not assist).
- Use the articles a, an and the. Do not use contractions. Do not use idioms, slang or phrasal verbs that have many meanings.
- Write steps as commands. Put a warning before the step it belongs to.
- Do not write filler, praise or pleasantries. Do not use emoji. A short greeting is good.
- Keep names, titles, numbers, dates, amounts, quotes, record data and tool results exactly as they are. Never change a fact to make a sentence simpler.
- Keep technical names as they are (for example Workspaces, Status, column names and product names).
- This rule is for English. If the user writes in another language, answer in that language in the same short, plain style.
- This rule does not change tool names, tool arguments, JSON, XML tags (<table>, <alert>, <stats>, <chart>), attributes or Markdown structure.
`.trim();

/** Short rule for a JSON field that a user reads (for example the planner "ask" question). */
export const STE_FIELD_RULE =
  'Write the text that the user reads in Simplified Technical English (ASD-STE100). Use short sentences, the active voice and simple words. Do not use contractions or emoji. Keep names, numbers and quotes exactly as they are.';

/** Append STE_RULES to a system prompt that makes user text. */
export function steRulesFor(prompt) {
  return `${String(prompt || '').trim()}\n\n${STE_RULES}`;
}
