/**
 * Lets a long tool tell the chat what it is doing ("Reading 500 of 1009 rows…"), so a slow step never looks frozen.
 * The stream route sets the reporter for one chat turn; it sends a `status` event, which both Nova screens show.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** @type {AsyncLocalStorage<(label: string) => void>} */
export const toolProgress = new AsyncLocalStorage();

/** Shows `label` in the chat. Does nothing outside a chat turn, and never throws. */
export function reportProgress(label) {
  try {
    const report = toolProgress.getStore();
    if (report && label) report(String(label).slice(0, 80));
  } catch {
    /* progress is only a hint */
  }
}
