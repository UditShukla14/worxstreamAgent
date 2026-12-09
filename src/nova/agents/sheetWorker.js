/** Turns an uploaded spreadsheet into CSV text. Runs as a worker thread (see attachments.js). */

import { parentPort, workerData } from 'node:worker_threads';
import XLSX from 'xlsx';

const { data, maxChars } = workerData;
const book = XLSX.read(Buffer.from(data), { type: 'buffer', sheetRows: 5000 });

let text = '';
for (const name of book.SheetNames) {
  text += `## Sheet: ${name}\n${XLSX.utils.sheet_to_csv(book.Sheets[name])}\n`;
  if (text.length > maxChars) break;
}
// One character over the limit lets the caller see that the file was cut.
parentPort.postMessage(text.slice(0, maxChars + 1));
