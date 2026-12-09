import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { FakeHost } from './fake-host.ts';
import { apply } from '../src/index.ts';

const SERVER = fileURLToPath(new URL('../../core/test/fixture/stdio-server.ts', import.meta.url));

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function exec(): any {
  return { signal: new AbortController().signal, agent: { id: 'a' }, callId: 'c' };
}

function liveDef(host: FakeHost, name: string): any {
  return host.registered.find((r) => !r.disposed && r.def.name === name)!.def;
}

test('stdio server: tools register, a crash reconnects and re-registers them, env stays out of the log', async () => {
  const host = new FakeHost();
  const value = `env-${randomBytes(12).toString('hex')}`;
  const servers = { st: { transport: 'stdio', command: process.execPath, args: [SERVER], env: { MCPC_FIXTURE_SECRET: value, MCPC_FIXTURE_STDERR: value } } };
  await apply(host as never, { servers: { get: () => servers }, listen: true, skills: true } as never);
  try {
    assert.deepEqual(host.live(), ['mcp__st__crash', 'mcp__st__echo', 'mcp__st__info']);
    const before = JSON.parse((await liveDef(host, 'mcp__st__info').execute({ names: ['MCPC_FIXTURE_SECRET'] }, exec())).content[0].text);
    assert.equal(before.env.MCPC_FIXTURE_SECRET, value);
    await assert.rejects(liveDef(host, 'mcp__st__crash').execute({}, exec()));
    await waitFor(() => host.logs.filter((l) => /mcp-client\(st\): connected, protocol 2026-07-28/.test(l.message)).length === 2);
    await waitFor(() => host.live().length === 3);
    const after = JSON.parse((await liveDef(host, 'mcp__st__info').execute({}, exec())).content[0].text);
    assert.notEqual(after.pid, before.pid);
    assert.match(host.logs.map((l) => l.message).join('\n'), /mcp-client\(st\): connection closed; reconnecting/);
    assert.equal(host.logs.map((l) => l.message).join('\n').includes(value), false, 'env value or child stderr leaked');
  } finally {
    await host.dispose();
  }
});
