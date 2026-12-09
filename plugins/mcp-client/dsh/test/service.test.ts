import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import { HttpFixture } from '../../core/test/fixture/http-fixture.ts';
import { FakeHost } from './fake-host.ts';
import { apply, Config } from '../src/index.ts';

const echoTool = { name: 'echo', inputSchema: { type: 'object' } };

const SKILL_BODY = '---\nname: g\ndescription: d\n---\n# G\n';
const SKILLS = () => ({
  skills: [{ uri: 'skill://g/SKILL.md', frontmatter: { name: 'g', description: 'd' }, resources: [{ uri: 'skill://g/SKILL.md', digest: `sha256:${createHash('sha256').update(SKILL_BODY).digest('hex')}`, size: Buffer.byteLength(SKILL_BODY) }] }],
  ttlMs: 0, cacheScope: 'public',
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function fixture(configure: (f: HttpFixture) => void = () => undefined): Promise<HttpFixture> {
  const f = new HttpFixture();
  f.tools = [echoTool];
  f.capabilities = { tools: {} };
  f.handlers.set('tools/call', () => ({ content: [{ type: 'text', text: 'ok' }] }));
  configure(f);
  await f.start();
  return f;
}

function schemaNode(json: any, id: number): any {
  return json.refs[String(id)];
}

test('config: header and env values are settings secrets, so the remote settings view never carries them', () => {
  const json = (Config as any).toJSON();
  const root = schemaNode(json, json.uid);
  const servers = schemaNode(json, root.dict.servers);
  assert.equal(servers.meta.volatile, true);
  const entry = schemaNode(json, servers.inner);
  for (const field of ['headers', 'env']) {
    const dict = schemaNode(json, entry.dict[field]);
    assert.equal(schemaNode(json, dict.inner).meta.role, 'secret', field);
  }
  assert.equal(schemaNode(json, entry.dict.url).meta.role, undefined, 'url stays visible');
});

test('config: an entry may set listen and skills; absent means the plugin-level value', () => {
  const parsed = Config({ listen: false, servers: { a: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', skills: false } } }) as any;
  const a = parsed.servers.get().a;
  assert.equal(a.skills, false);
  assert.equal(a.listen, undefined);
  assert.equal(parsed.listen, false);
});

test('provides mcpClient: a connected server reports protocol, tool names and skill count', async () => {
  const f = await fixture((x) => {
    x.capabilities = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    x.handlers.set('skills/list', SKILLS);
  });
  const host = new FakeHost();
  try {
    await apply(host as never, { servers: { get: () => ({ fx: { transport: 'streamable-http', url: f.url } }) }, listen: false, skills: true } as never);
    const service = host.get('mcpClient');
    assert.ok(service, 'service provided');
    await waitFor(() => service.list()[0]?.skillCount !== undefined);
    const [view] = service.list();
    assert.equal(view.state, 'connected');
    assert.equal(view.protocolVersion, '2026-07-28');
    assert.deepEqual(view.tools, ['mcp__fx__echo']);
    assert.equal(view.skillCount, 1);
    assert.equal(view.transport, 'streamable-http');
    assert.ok(host.count('mcp-client/status') > 0, 'status event emitted');
  } finally { await host.dispose(); await f.close(); }
});

test('registered tools leave isConcurrencySafe unset, so Code Mode applies the mcp-ui parallel list by name', async () => {
  const f = await fixture();
  const host = new FakeHost();
  try {
    await apply(host as never, { servers: { get: () => ({ fx: { transport: 'streamable-http', url: f.url } }) }, listen: false, skills: false } as never);
    const def = host.registered.find((r) => !r.disposed)!.def;
    assert.equal(def.name, 'mcp__fx__echo');
    assert.equal(def.isConcurrencySafe, undefined);
  } finally { await host.dispose(); await f.close(); }
});

test('disabled, invalid, missing-value and conflicting entries each report why they are not connected', async () => {
  const f = await fixture();
  const host = new FakeHost();
  host.services.mcpManager = {
    list: () => [{ name: 'repl', configured: true, status: { state: 'connected' } }],
    config: { servers: { get: () => ({ repl: { transport: 'streamable-http', url: 'http://127.0.0.1:9/other', enabled: true } }) } },
  };
  const token = `Bearer t-${randomBytes(12).toString('hex')}`;
  const servers = {
    off: { transport: 'streamable-http', url: f.url, enabled: false },
    bad: { transport: 'streamable-http', url: 'not a url', headers: { Authorization: token } },
    gap: { transport: 'streamable-http', url: f.url, headers: { Authorization: undefined } },
    repl: { transport: 'streamable-http', url: f.url },
  };
  try {
    await apply(host as never, { servers: { get: () => servers }, listen: false, skills: false } as never);
    const byName = Object.fromEntries(host.get('mcpClient').list().map((v: any) => [v.name, v]));
    assert.deepEqual(Object.keys(byName), ['bad', 'gap', 'off', 'repl'], 'name order');
    assert.equal(byName.off.state, 'disabled');
    assert.equal(byName.bad.state, 'invalid');
    assert.match(byName.bad.reason, /servers\.bad\.url: not a valid URL/);
    assert.equal(byName.gap.state, 'skipped');
    assert.match(byName.gap.reason, /headers\.Authorization: no value/);
    assert.equal(byName.repl.state, 'skipped');
    assert.deepEqual(byName.repl.conflict, { server: 'repl', kind: 'name' });
    assert.equal(JSON.stringify(host.get('mcpClient').list()).includes(token), false, 'a header value leaked into the views');
  } finally { await host.dispose(); await f.close(); }
});

test('a settings change applies live: the next volatile update connects the new server and the view follows', async () => {
  const f = await fixture();
  const host = new FakeHost();
  let servers: Record<string, unknown> = { fx: { transport: 'streamable-http', url: f.url, enabled: false } };
  try {
    await apply(host as never, { servers: { get: () => servers }, listen: false, skills: false } as never);
    const service = host.get('mcpClient');
    assert.equal(service.list()[0].state, 'disabled');
    const before = host.count('mcp-client/status');
    servers = { fx: { transport: 'streamable-http', url: f.url, enabled: true } };
    host.emit('loader/volatile-update', [['servers', 'fx', 'enabled']]);
    await waitFor(() => service.list()[0].state === 'connected');
    assert.deepEqual(service.list()[0].tools, ['mcp__fx__echo']);
    assert.ok(host.count('mcp-client/status') > before);
    servers = {};
    host.emit('loader/volatile-update', [['servers', 'fx']]);
    await waitFor(() => service.list().length === 0 && host.live().length === 0);
  } finally { await host.dispose(); await f.close(); }
});

test('restart reconnects a live server; restarting a disabled one is refused', async () => {
  const f = await fixture();
  const host = new FakeHost();
  try {
    await apply(host as never, { servers: { get: () => ({ fx: { transport: 'streamable-http', url: f.url }, off: { transport: 'streamable-http', url: f.url, enabled: false } }) }, listen: false, skills: false } as never);
    const service = host.get('mcpClient');
    const discovers = f.calls('server/discover').length;
    await service.restart('fx');
    await waitFor(() => service.list().find((v: any) => v.name === 'fx').state === 'connected');
    assert.ok(f.calls('server/discover').length > discovers, 'a new connection was made');
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
    await assert.rejects(service.restart('off'), /not running/);
    await assert.rejects(service.restart('nope'), /no server/);
  } finally { await host.dispose(); await f.close(); }
});

test('probe opens a separate connection, even for a disabled server, and registers nothing', async () => {
  const f = await fixture();
  const host = new FakeHost();
  try {
    await apply(host as never, { servers: { get: () => ({ off: { transport: 'streamable-http', url: f.url, enabled: false } }) }, listen: false, skills: false } as never);
    const result = await host.get('mcpClient').probe('off');
    assert.equal(result.ok, true);
    assert.equal(result.protocolVersion, '2026-07-28');
    assert.deepEqual(result.tools, ['mcp__off__echo']);
    assert.deepEqual(host.live(), []);
    const failed = await host.get('mcpClient').probe('nope');
    assert.equal(failed.ok, false);
  } finally { await host.dispose(); await f.close(); }
});

test('an entry with listen false opens no listen stream; skills false lists no skills for that server', async () => {
  const f = await fixture((x) => {
    x.capabilities = { tools: { listChanged: true }, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    x.handlers.set('skills/list', SKILLS);
  });
  const host = new FakeHost();
  try {
    await apply(host as never, { servers: { get: () => ({ fx: { transport: 'streamable-http', url: f.url, listen: false, skills: false } }) }, listen: true, skills: true } as never);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(f.openStreams, 0);
    const listed = await host.providers[0].list({});
    assert.deepEqual(listed.candidates, []);
  } finally { await host.dispose(); await f.close(); }
});
