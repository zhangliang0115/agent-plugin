import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { REDACTED_VALUE, redactValues, serverView } from '../src/service.ts';

const base = { name: 'repl', transport: 'streamable-http' as const, enabled: true, secrets: [] as string[] };

test('a disabled entry reads as disabled, whatever else is known', () => {
  const view = serverView({ ...base, enabled: false, problem: { kind: 'invalid', message: 'x' } });
  assert.equal(view.state, 'disabled');
  assert.deepEqual(view.tools, []);
});

test('an entry that fails validation reads as invalid with the message', () => {
  const view = serverView({ ...base, problem: { kind: 'invalid', message: 'servers.repl.url: not a valid URL' } });
  assert.equal(view.state, 'invalid');
  assert.equal(view.reason, 'servers.repl.url: not a valid URL');
});

test('a missing value and a manager conflict read as skipped, the conflict names the other side', () => {
  const missing = serverView({ ...base, problem: { kind: 'missing-value', message: 'servers.repl.headers.Authorization: no value' } });
  assert.equal(missing.state, 'skipped');
  assert.equal(missing.conflict, undefined);
  const conflict = serverView({ ...base, problem: { kind: 'conflict', message: 'mcp-manager already runs', conflict: { server: 'repl', kind: 'name' } } });
  assert.equal(conflict.state, 'skipped');
  assert.deepEqual(conflict.conflict, { server: 'repl', kind: 'name' });
});

test('runtime facts map to connecting, retrying, connected and auth-rejected', () => {
  assert.equal(serverView({ ...base, live: { connected: false, attempt: 0, tools: [] } }).state, 'connecting');
  const retrying = serverView({ ...base, live: { connected: false, attempt: 2, tools: [], lastError: 'ECONNREFUSED' } });
  assert.equal(retrying.state, 'retrying');
  assert.equal(retrying.attempt, 2);
  assert.equal(retrying.lastError, 'ECONNREFUSED');
  const connected = serverView({ ...base, live: { connected: true, attempt: 0, tools: ['mcp__repl__run_script'], protocolVersion: '2026-07-28', skillCount: 1 } });
  assert.equal(connected.state, 'connected');
  assert.equal(connected.protocolVersion, '2026-07-28');
  assert.deepEqual(connected.tools, ['mcp__repl__run_script']);
  assert.equal(connected.skillCount, 1);
  assert.equal(serverView({ ...base, live: { connected: false, attempt: 1, tools: [], rejected: 'invalid_client' } }).state, 'auth-rejected');
});

test('a server never seen by the runtime yet reads as connecting', () => {
  assert.equal(serverView(base).state, 'connecting');
});

test('reason and lastError never carry a configured header or env value', () => {
  const secret = `Bearer t-${randomBytes(12).toString('hex')}`;
  const view = serverView({ ...base, secrets: [secret, 'abc'], live: { connected: false, attempt: 1, tools: [], lastError: `401 for ${secret} abc` } });
  assert.equal(view.lastError, `401 for ${REDACTED_VALUE} abc`);
  assert.equal(redactValues('x', []), 'x');
});
