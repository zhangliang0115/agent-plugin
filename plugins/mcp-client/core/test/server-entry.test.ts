import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { DEFAULT_TOOL_CALL_TIMEOUT_MS, findManagerConflicts, normalizeEntry } from '../src/server-entry.ts';

test('defaults the tool call timeout to 120000 ms, matching code-mode timeoutMs', () => {
  const entry = normalizeEntry('repl', { transport: 'streamable-http', url: 'http://localhost:8787/mcp' });
  assert.equal(DEFAULT_TOOL_CALL_TIMEOUT_MS, 120_000);
  assert.equal(entry.toolCallTimeoutMs, 120_000);
  assert.equal(entry.protocolVersion, '2026-07-28');
  assert.equal(entry.enabled, true);
});

test('rejects a server name the DSH tool namespace cannot hold', () => {
  assert.throws(() => normalizeEntry('bad name', { transport: 'stdio', command: 'node' }), /server name/);
});

test('rejects cross-transport fields', () => {
  assert.throws(() => normalizeEntry('a', { transport: 'stdio', command: 'node', url: 'http://x' }), /"url" is not a stdio field/);
  assert.throws(() => normalizeEntry('a', { transport: 'streamable-http' }), /requires "url"/);
});

test('reports a server that mcp-manager already runs under the same name', () => {
  const ours = { repl: normalizeEntry('repl', { transport: 'streamable-http', url: 'http://localhost:8787/mcp' }) };
  const conflicts = findManagerConflicts(ours, [{ name: 'repl', enabled: true }]);
  assert.deepEqual(conflicts.map((c) => c.name), ['repl']);
  assert.match(conflicts[0]!.reason, /mcp-manager/);
});

test('reports a server that mcp-manager runs under another name at the same URL', () => {
  const ours = { mine: normalizeEntry('mine', { transport: 'streamable-http', url: 'http://localhost:8787/mcp/' }) };
  const conflicts = findManagerConflicts(ours, [{ name: 'repl', enabled: true, url: 'http://localhost:8787/mcp' }]);
  assert.deepEqual(conflicts.map((c) => c.name), ['mine']);
});

test('ignores servers that mcp-manager has disabled', () => {
  const ours = { repl: normalizeEntry('repl', { transport: 'streamable-http', url: 'http://localhost:8787/mcp' }) };
  assert.deepEqual(findManagerConflicts(ours, [{ name: 'repl', enabled: false, url: 'http://localhost:8787/mcp' }]), []);
});

const http = { transport: 'streamable-http' as const, url: 'https://mcp.example.com/mcp' };
const cc = { type: 'client-credentials', clientId: 'cli', issuer: 'https://auth.example.com', clientSecretRef: 'MY_SECRET' };

test('an entry without auth has no auth field, so its key is unchanged', () => {
  const entry = normalizeEntry('a', http);
  assert.equal('auth' in entry, false);
});

test('accepts the three non-interactive auth types and keeps only references', () => {
  assert.deepEqual(normalizeEntry('a', { ...http, auth: { ...cc, scope: 'read' } }).auth, { ...cc, scope: 'read' });
  assert.deepEqual(
    normalizeEntry('a', { ...http, auth: { type: 'private-key-jwt', clientId: 'svc', issuer: 'https://auth.example.com', privateKeyRef: 'MY_KEY', algorithm: 'ES256' } }).auth,
    { type: 'private-key-jwt', clientId: 'svc', issuer: 'https://auth.example.com', privateKeyRef: 'MY_KEY', algorithm: 'ES256' },
  );
  assert.equal(normalizeEntry('a', { ...http, auth: { type: 'static-jwt', clientId: 'svc', issuer: 'https://auth.example.com', assertionRef: 'MY_JWT' } }).auth?.type, 'static-jwt');
});

test('rejects auth on stdio, next to an Authorization header, or with fields of another type', () => {
  assert.throws(() => normalizeEntry('a', { transport: 'stdio', command: 'node', auth: cc }), /servers\.a\.auth: only a streamable-http server/);
  assert.throws(() => normalizeEntry('a', { ...http, headers: { authorization: 'Bearer x' }, auth: cc }), /servers\.a\.auth: remove headers\.authorization/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { ...cc, privateKeyRef: 'K' } }), /servers\.a\.auth\.privateKeyRef: not a client-credentials field/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { ...cc, clientSecret: 'x' } as never }), /servers\.a\.auth\.clientSecret: unknown field/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { ...cc, type: 'authorization-code' } }), /servers\.a\.auth\.type: must be/);
});

test('requires a client id, an https or loopback issuer, and the type-specific fields', () => {
  const { clientId: _c, ...noId } = cc;
  assert.throws(() => normalizeEntry('a', { ...http, auth: noId as never }), /auth\.clientId: required/);
  const { issuer: _i, ...noIssuer } = cc;
  assert.throws(() => normalizeEntry('a', { ...http, auth: noIssuer as never }), /auth\.issuer: required/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { ...cc, issuer: 'http://auth.example.com' } }), /auth\.issuer: must be an https URL/);
  assert.doesNotThrow(() => normalizeEntry('a', { ...http, auth: { ...cc, issuer: 'http://127.0.0.1:9000' } }));
  const { clientSecretRef: _s, ...noSecret } = cc;
  assert.throws(() => normalizeEntry('a', { ...http, auth: noSecret as never }), /auth\.clientSecretRef: required/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { type: 'private-key-jwt', clientId: 'svc', issuer: 'https://auth.example.com', privateKeyRef: 'K' } }), /auth\.algorithm: required/);
  assert.throws(() => normalizeEntry('a', { ...http, auth: { type: 'private-key-jwt', clientId: 'svc', issuer: 'https://auth.example.com', privateKeyRef: 'K', algorithm: 'HS256' } }), /auth\.algorithm: must be one of/);
});

test('a reference must be a variable name, and a literal secret put there is not echoed', () => {
  const literal = `sk-${randomBytes(12).toString('hex')}/+=`;
  assert.throws(
    () => normalizeEntry('a', { ...http, auth: { ...cc, clientSecretRef: literal } }),
    (error: Error) => /auth\.clientSecretRef: must be a credential or environment variable name/.test(error.message) && !error.message.includes(literal),
  );
});

test('a header, env or arg without a value is reported by path, without any value', async () => {
  const { MissingValueError } = await import('../src/server-entry.ts');
  const present = `v-${randomBytes(8).toString('hex')}`;
  const cases: [Parameters<typeof normalizeEntry>[1], string][] = [
    [{ transport: 'streamable-http', url: 'https://x/mcp', headers: { 'X-Present': present, Authorization: undefined as never } }, 'headers.Authorization'],
    [{ transport: 'streamable-http', url: 'https://x/mcp', headers: { Authorization: null as never } }, 'headers.Authorization'],
    [{ transport: 'stdio', command: 'node', env: { PRESENT: present, API_TOKEN: undefined as never } }, 'env.API_TOKEN'],
    [{ transport: 'stdio', command: 'node', args: ['--a', undefined as never] }, 'args[1]'],
  ];
  for (const [input, field] of cases) {
    assert.throws(() => normalizeEntry('repl', input), (error: unknown) => {
      assert.ok(error instanceof MissingValueError, `expected MissingValueError for ${field}`);
      assert.equal(error.server, 'repl');
      assert.equal(error.field, field);
      assert.equal(error.message, `servers.repl.${field}: no value (for example an unset environment variable); this server is skipped`);
      assert.equal(error.message.includes(present), false);
      return true;
    });
  }
});

test('an empty string header is a value, not a missing one', () => {
  assert.deepEqual(normalizeEntry('a', { transport: 'streamable-http', url: 'https://x/mcp', headers: { 'X-Empty': '' } }).headers, { 'X-Empty': '' });
});

test('listen and skills default to the plugin-level values and an entry may override them', () => {
  const plain = normalizeEntry('a', http);
  assert.equal(plain.listen, true);
  assert.equal(plain.skills, true);
  const defaults = normalizeEntry('a', http, { listen: false, skills: false });
  assert.equal(defaults.listen, false);
  assert.equal(defaults.skills, false);
  const own = normalizeEntry('a', { ...http, listen: true, skills: false }, { listen: false, skills: true });
  assert.equal(own.listen, true);
  assert.equal(own.skills, false);
});

test('a conflict names the mcp-manager server and whether the name or the endpoint matched', () => {
  const byName = findManagerConflicts({ repl: normalizeEntry('repl', http) }, [{ name: 'repl', enabled: true }]);
  assert.deepEqual([byName[0]!.server, byName[0]!.kind], ['repl', 'name']);
  const byUrl = findManagerConflicts({ mine: normalizeEntry('mine', http) }, [{ name: 'other', enabled: true, url: http.url }]);
  assert.deepEqual([byUrl[0]!.server, byUrl[0]!.kind], ['other', 'endpoint']);
});
