import { test } from 'node:test';
import assert from 'node:assert/strict';

import { publicToolName } from '../src/tool-name.ts';

// Vectors computed with the algorithm in DSH 0.2.2-rc.5 `dsh-mcp-client/src/tools.ts` (publicToolName).
test('keeps the DSH name for a clean server and tool', () => {
  assert.equal(publicToolName('repl', 'run_script'), 'mcp__repl__run_script');
});

test('replaces invalid characters and appends the identity hash like DSH', () => {
  assert.equal(publicToolName('fs', 'read.file'), 'mcp__fs__read_file_a70c27002fc8');
});

test('truncates to 64 characters with the identity hash like DSH', () => {
  const name = publicToolName('srv', 'x'.repeat(80));
  assert.equal(name, 'mcp__srv__xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx_cfc51d92f062');
  assert.equal(name.length, 64);
});
