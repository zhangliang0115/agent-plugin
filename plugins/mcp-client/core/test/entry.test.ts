import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as entry from '../src/entry.ts';

test('the entry module exports the configuration rules and the service contract', () => {
  for (const name of ['normalizeEntry', 'normalizeAuth', 'findManagerConflicts', 'serverView', 'redactValues', 'authRefs']) {
    assert.equal(typeof (entry as Record<string, unknown>)[name], 'function', name);
  }
  assert.equal(entry.MCP_CLIENT_SERVICE, 'mcpClient');
  assert.equal(entry.MCP_CLIENT_STATUS_EVENT, 'mcp-client/status');
  assert.deepEqual([...entry.AUTH_TYPES], ['client-credentials', 'private-key-jwt', 'static-jwt']);
});

test('the entry module loads without the MCP SDK or Node built-ins, so a browser bundle can use it', () => {
  // Refuse every @modelcontextprotocol and node: import, then load the module in a fresh process.
  const target = fileURLToPath(new URL('../src/entry.ts', import.meta.url));
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(spec, ctx, next) { if (spec.startsWith('@modelcontextprotocol/') || spec.startsWith('node:')) throw new Error('not browser-safe: ' + spec); return next(spec, ctx); } });
    const m = await import(${JSON.stringify(target)});
    console.log(typeof m.normalizeEntry);
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'function');
});
