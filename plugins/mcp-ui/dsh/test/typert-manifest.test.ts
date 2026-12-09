import { test } from 'node:test';
import assert from 'node:assert/strict';

import { TYPERT } from '../src/typert.ts';

// These checks mirror what DSH's typert-loader requires of a host face
// (dsh-typert-loader lib/index.js, validateTypertManifest). A manifest that fails there stops the
// whole desktop app from starting, so the shape is pinned here.

test('declares the host face of this package', () => {
  assert.equal(TYPERT.package, '@zhangliang0115/mcp-ui');
  assert.equal(TYPERT.face, 'host');
  assert.ok(Array.isArray(TYPERT.schemas));
});

test('every service has documentation tags, members and a types array', () => {
  for (const service of TYPERT.model.services) {
    assert.ok(Array.isArray(service.tags), 'tags');
    assert.ok(service.key.length > 0 && service.exportName.length > 0);
    assert.ok(Array.isArray(service.members) && service.members.length > 0, 'members');
    for (const member of service.members) assert.ok(member.name.length > 0 && member.signature.length > 0 && member.kind.length > 0);
    const types = (service as { types?: unknown }).types;
    assert.ok(Array.isArray(types), 'types must be an array');
    for (const type of types as ReadonlyArray<{ name: string; declaration: string }>) assert.ok(type.name.length > 0 && type.declaration.length > 0);
  }
});

test('events and objects are arrays', () => {
  assert.ok(Array.isArray(TYPERT.model.events));
  assert.ok(Array.isArray(TYPERT.model.objects));
});

test('the watch invocation is a direct stream with a strict result codec', () => {
  const [watch] = TYPERT.invocations;
  assert.equal(watch?.id, '@zhangliang0115/mcp-ui#mcpTools/watch');
  assert.equal(watch?.service, 'mcpTools');
  assert.equal(watch?.namespace, 'mcpTools');
  assert.equal(watch?.method, 'watch');
  assert.equal(watch?.mode, 'stream');
  assert.equal(watch?.invocation.kind, 'direct');
  assert.equal(watch?.result.mode, 'strict');
  assert.ok((watch?.result.typeSymbol ?? '').length > 0);
  assert.equal(typeof watch?.result.create, 'function');
});

test('restartClient and probeClient are direct strict methods taking the server name, listed as service members', () => {
  const byMethod = new Map(TYPERT.invocations.map(invocation => [invocation.method, invocation]));
  for (const method of ['restartClient', 'probeClient']) {
    const invocation = byMethod.get(method);
    assert.equal(invocation?.id, `@zhangliang0115/mcp-ui#mcpTools/${method}`);
    assert.equal(invocation?.service, 'mcpTools');
    assert.equal(invocation?.invocation.kind, 'direct');
    assert.equal(invocation?.mode, undefined, `${method} is not a stream`);
    assert.equal(invocation?.result.mode, 'strict');
    assert.deepEqual(invocation?.parameters.map(parameter => parameter.name), ['name']);
    const parameter = invocation?.parameters[0] as unknown as { codec: { create: unknown }; strictCodec: { create: unknown } };
    assert.equal(typeof parameter.codec.create, 'function');
    assert.equal(typeof parameter.strictCodec.create, 'function');
  }
  const members = TYPERT.model.services[0]?.members.map(member => member.name);
  assert.deepEqual(members, ['watch', 'restartClient', 'probeClient']);
});

test('the watch result codec keeps the source and the mcp-client detail', () => {
  const [watch] = TYPERT.invocations;
  const schema = (watch!.result as unknown as { create(): { parse(value: unknown): unknown } }).create();
  const parsed = schema.parse([{
    source: 'mcp-client', name: 'repl', configured: true, status: { state: 'skipped', reason: 'r' }, tools: [], truncated: false,
    client: { transport: 'streamable-http', enabled: true, conflict: { server: 'repl', kind: 'name' } },
  }]) as { source: string; client: { conflict: unknown } }[];
  assert.equal(parsed[0]?.source, 'mcp-client');
  assert.deepEqual(parsed[0]?.client.conflict, { server: 'repl', kind: 'name' });
});
