/**
 * Every tool gives the model its real input schema, not the permissive fallback.
 */

import { it } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORXSTREAM_BASE_URL ||= 'http://localhost';

it('converts every tool input schema', async () => {
  await import('../src/mcp/tools/index.js');
  const { getAnthropicTools } = await import('../src/mcp/server.js');
  const warnings = [];
  const warn = console.warn;
  console.warn = (m) => warnings.push(String(m));
  try {
    getAnthropicTools();
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warnings.filter((m) => m.includes('Failed to convert input schema')), []);
});
