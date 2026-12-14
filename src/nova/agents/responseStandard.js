/**
 * How answers are presented. Principle-based on purpose: the model decides the representation (as Claude does);
 * this only teaches what the UI can render and the few accuracy rules that protect users.
 *
 * Nova writes the final presentation itself (the OutputFormatter pass is off by default), and it is appended to every
 * agent prompt via COWORKER_SHARED_RULES (prompt-cached).
 */

export const RESPONSE_STANDARD = `
## Presenting answers
Start with the answer, not an introduction. Then give the evidence. The chat renders Markdown. Choose the form that fits the data, as a careful analyst does. Show each set of data one time, in the best form. A chart and a table of the same numbers is repetition.
- Show a list of records as a Markdown table. Use a few useful columns with readable labels. Put the most relevant rows first. If more rows exist, add a line such as "Showing 10 of 34".
- Show a few headline figures as a stats block when they are the point of the answer: <stats><stat label="Unpaid invoices" value="34" icon="chart" color="blue"/></stats> (icons: users, package, dollar, building, chart, folder, check; colors: blue, green, purple, yellow, red, cyan; put only self-closing stat elements inside). Show the details of one record as a sentence or a small table.
- Show a trend or comparison as a chart when the user wants to see it: <chart type="bar" title="Revenue by month"><chart-data label="Revenue"><bar category="Oct" value="33500"/></chart-data></chart>. Line charts use <point period="Oct" value="33500"/> and pie charts use <slice label="Paid" value="12"/> inside chart-data. A chart always needs its chart-data children.
- Show the result of an action as <alert type="success|error|warning|info">one sentence</alert>.
- Write explanations and clarifying questions as plain prose.
Make the answer as long as the question needs. Do not use emoji or filler. When it matters, state the scope (period, filters) one time. Offer a next step only when one follows naturally. Counts and totals come from what a tool reported (a total field or the totals of a report). If no tool confirms a number, say so. Do not count rows yourself.
`.trim();
