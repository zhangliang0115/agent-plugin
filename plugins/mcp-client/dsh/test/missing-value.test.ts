import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { HttpFixture } from '../../core/test/fixture/http-fixture.ts';
import { FakeHost } from './fake-host.ts';
import { apply, Config } from '../src/index.ts';

const echoTool = { name: 'echo', inputSchema: { type: 'object' } };

function serversOf(parsed: any): Record<string, any> {
  return typeof parsed.servers?.get === 'function' ? parsed.servers.get() : parsed.servers;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('config: a header, env or arg without a value does not fail the plugin config', () => {
  const parsed = Config({
    servers: {
      repl: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: undefined } },
      nul: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', headers: { Authorization: null } },
      st: { transport: 'stdio', command: 'node', args: ['a', undefined], env: { TOKEN: undefined } },
      ok: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' },
    },
  });
  assert.deepEqual(Object.keys(serversOf(parsed)).sort(), ['nul', 'ok', 'repl', 'st']);
});

test('config: a non-string header value is still rejected', () => {
  assert.throws(() => Config({ servers: { a: { transport: 'streamable-http', url: 'http://x/mcp', headers: { A: 1 } } } }));
});

test('a server whose header has no value is skipped with a warning; the other server connects', async () => {
  const fixture = new HttpFixture();
  fixture.tools = [echoTool];
  fixture.capabilities = { tools: {} };
  fixture.handlers.set('tools/call', () => ({ content: [{ type: 'text', text: 'ok' }] }));
  await fixture.start();
  const present = `v-${randomBytes(12).toString('hex')}`;
  const host = new FakeHost();
  let servers: Record<string, unknown> = {
    repl: { transport: 'streamable-http', url: 'http://127.0.0.1:9/mcp', headers: { 'X-Present': present, Authorization: undefined } },
    good: { transport: 'streamable-http', url: fixture.url },
  };
  try {
    const parsed = Config({ servers }) as any;
    await apply(host as never, { servers: { get: () => servers }, listen: parsed.listen, skills: parsed.skills } as never);
    assert.deepEqual(host.live(), ['mcp__good__echo']);
    const warn = host.logs.filter((l) => l.level === 'warn').map((l) => l.message);
    assert.ok(
      warn.includes('mcp-client(repl): skipped: servers.repl.headers.Authorization: no value (for example an unset environment variable); this server is skipped'),
      `warn lines: ${JSON.stringify(warn)}`,
    );
    assert.equal(host.logs.some((l) => l.level === 'error'), false, 'a missing value is a warning, not an error');
    assert.equal(host.logs.map((l) => l.message).join('\n').includes(present), false, 'a header value leaked into the log');
    // Fixing the entry and reloading the config connects it.
    servers = { ...servers, repl: { transport: 'streamable-http', url: fixture.url, headers: { Authorization: 'Bearer fixed' } } };
    host.emit('loader/volatile-update');
    await waitFor(() => host.live().includes('mcp__repl__echo'));
    assert.deepEqual(host.live(), ['mcp__good__echo', 'mcp__repl__echo']);
  } finally {
    await host.dispose();
    await fixture.close();
  }
});
