import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { HttpFixture } from '../../core/test/fixture/http-fixture.ts';
import { FakeHost } from './fake-host.ts';
import { apply, Config, inject, name } from '../src/index.ts';

const echoTool = { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };

function volatile<T>(value: T): { get(): T } {
  return { get: () => value };
}

function execOf(signal = new AbortController().signal): any {
  return { signal, agent: { id: 'agent-1' }, callId: 'c1' };
}

async function setup(configure: (f: HttpFixture) => void, extra: Record<string, unknown> = {}, host = new FakeHost()): Promise<{ host: FakeHost; fixture: HttpFixture; done: () => Promise<void> }> {
  const fixture = new HttpFixture();
  configure(fixture);
  await fixture.start();
  await apply(host as never, { servers: volatile({ fx: { transport: 'streamable-http', url: fixture.url, ...extra } }), listen: true, skills: true } as never);
  return { host, fixture, done: async () => { await host.dispose(); await fixture.close(); } };
}

test('declares the plugin name, the tools dependency, and a volatile servers config', () => {
  assert.equal(name, 'mcp-client');
  assert.deepEqual(inject, ['tools']);
  const parsed = Config({ servers: { a: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' } } });
  assert.equal(parsed.listen, true);
  assert.equal(parsed.skills, true);
});

test('registers server tools under the DSH name with no host deadline', async () => {
  const { host, done } = await setup((f) => { f.tools = [echoTool]; });
  try {
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
    const def = host.registered[0]!.def;
    assert.equal(def.timeoutMs, undefined);
    assert.equal(def.description, 'Echo');
  } finally { await done(); }
});

test('executes a tool through the 2026-07-28 connection and projects text like DSH', async () => {
  const { host, fixture, done } = await setup((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => ({ content: [{ type: 'text', text: `echo:${p.arguments.text}` }] }));
  });
  try {
    const def = host.registered[0]!.def;
    const value = await def.execute({ text: 'hi' }, execOf());
    assert.deepEqual(value, { content: [{ type: 'text', text: 'echo:hi' }] });
    assert.deepEqual(def.output.render({}, value), [{ type: 'text', text: 'echo:hi' }]);
    assert.equal(fixture.calls('tools/call')[0]!.headers['mcp-protocol-version'], '2026-07-28');
  } finally { await done(); }
});

test('ttlMs 0 without listChanged does not refetch or re-register tools on every call', async () => {
  const { host, fixture, done } = await setup((f) => {
    f.tools = [echoTool];
    f.toolsTtlMs = 0;
    f.capabilities = { tools: {} };
    f.handlers.set('tools/call', () => ({ content: [{ type: 'text', text: 'ok' }] }));
  });
  try {
    for (let i = 0; i < 3; i += 1) await host.registered[0]!.def.execute({}, execOf());
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fixture.calls('tools/list').length, 1);
    assert.equal(host.registered.filter((r) => r.disposed).length, 0);
  } finally { await done(); }
});

test('an expired positive ttlMs refetches once after the call, and an unchanged list is not re-registered', async () => {
  const { host, fixture, done } = await setup((f) => {
    f.tools = [echoTool];
    f.toolsTtlMs = 30;
    f.capabilities = { tools: {} };
    f.handlers.set('tools/call', () => ({ content: [{ type: 'text', text: 'ok' }] }));
  });
  try {
    await new Promise((r) => setTimeout(r, 60));
    await host.registered[0]!.def.execute({}, execOf());
    await waitFor(() => fixture.calls('tools/list').length === 2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(host.registered.filter((r) => r.disposed).length, 0);
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
  } finally { await done(); }
});

test('a tool whose server requires tasks runs through task polling instead of failing', async () => {
  let gets = 0;
  const { host, done } = await setup((f) => {
    f.tools = [{ ...echoTool, execution: { taskSupport: 'required' } }];
    f.handlers.set('tools/call', () => ({ resultType: 'task', taskId: 't', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 10 }));
    f.handlers.set('tasks/get', () => (++gets < 2
      ? { taskId: 't', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 10 }
      : { taskId: 't', status: 'completed', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, result: { content: [{ type: 'text', text: 'task done' }] } }));
  });
  try {
    const value = await host.registered[0]!.def.execute({}, execOf());
    assert.deepEqual(value.content, [{ type: 'text', text: 'task done' }]);
  } finally { await done(); }
});

test('an input_required elicitation becomes a user question with the calling agent, and the answer is sent back', async () => {
  const host = new FakeHost();
  host.answer = async (request) => ({
    answers: [{ id: request.questions[0].id, selected: ['提供'] }, { id: 'name', selected: [], custom: 'Ada' }],
  });
  const { fixture, done } = await setup((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => (p.inputResponses === undefined
      ? { resultType: 'input_required', requestState: 's1', inputRequests: { who: { method: 'elicitation/create', params: { mode: 'form', message: 'Your name?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } } } } }
      : { content: [{ type: 'text', text: `hello ${p.inputResponses.who.content.name}` }] }));
  }, {}, host);
  try {
    const exec = execOf();
    const value = await host.registered[0]!.def.execute({}, exec);
    assert.deepEqual(value.content, [{ type: 'text', text: 'hello Ada' }]);
    assert.equal(host.questions.length, 1);
    assert.equal(host.questions[0].agent, exec.agent);
    assert.match(host.questions[0].questions[0].question, /fx/);
    assert.equal(fixture.calls('tools/call')[1]!.params.requestState, 's1');
  } finally { await done(); }
});

test('without a question answerer the elicitation is cancelled and the call still completes', async () => {
  const { host, done } = await setup((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => (p.inputResponses === undefined
      ? { resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: { message: 'x', requestedSchema: { type: 'object', properties: {} } } } } }
      : { content: [{ type: 'text', text: `action=${p.inputResponses.q.action}` }] }));
  });
  try {
    const value = await host.registered[0]!.def.execute({}, execOf());
    assert.deepEqual(value.content, [{ type: 'text', text: 'action=cancel' }]);
  } finally { await done(); }
});

test('re-registers tools when the server sends tools/list_changed on the listen stream', async () => {
  const { host, fixture, done } = await setup((f) => { f.tools = [echoTool]; f.capabilities = { tools: { listChanged: true } }; });
  try {
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
    await waitFor(() => fixture.openStreams === 1);
    fixture.tools = [echoTool, { ...echoTool, name: 'shout' }];
    fixture.notify('notifications/tools/list_changed', 'toolsListChanged');
    await waitFor(() => host.live().length === 2);
    assert.deepEqual(host.live(), ['mcp__fx__echo', 'mcp__fx__shout']);
  } finally { await done(); }
});

test('publishes MCP skills through one provider, loads SKILL.md only on get, and tags the origin', async () => {
  const body = '---\nname: guide\ndescription: How to use fx\nallowed-tools: Bash\n---\n# Guide\nCall echo.\n';
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  const { host, fixture, done } = await setup((f) => {
    f.capabilities = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    f.handlers.set('skills/list', () => ({
      skills: [{ uri: 'skill://guide/SKILL.md', frontmatter: { name: 'guide', description: 'How to use fx', 'allowed-tools': 'Bash' }, resources: [{ uri: 'skill://guide/SKILL.md', digest, size: Buffer.byteLength(body) }] }],
      ttlMs: 60000, cacheScope: 'public',
    }));
    f.handlers.set('resources/read', (p) => ({ contents: [{ uri: p.uri, mimeType: 'text/markdown', text: body }], ttlMs: 0, cacheScope: 'public' }));
  });
  try {
    const provider = host.providers[0];
    assert.equal(provider.name, 'mcp-client');
    const listed = await provider.list({});
    const candidates = Array.isArray(listed) ? listed : listed.candidates;
    assert.equal(candidates.length, 1);
    const c = candidates[0];
    assert.equal(c.name, 'fx-guide');
    assert.equal(c.source, 'mcp:fx');
    assert.equal(c.provider, 'mcp-client');
    assert.match(c.description, /\[MCP fx\]/);
    assert.equal(fixture.calls('resources/read').length, 0, 'listing reads no skill file');
    const def = await provider.get(c, {});
    assert.equal(def.name, 'fx-guide');
    assert.match(def.content, /# Guide/);
    assert.match(def.content, /MCP server "fx"/);
    assert.equal(def.metadata, undefined, 'frontmatter such as allowed-tools is not passed through');
    assert.equal(def.resourceBase.kind, 'opaque');
    assert.match(def.resourceBase.description, /skill:\/\/guide/);
  } finally { await done(); }
});

test('registers the server with the MCP resource tools and its instructions with the system prompt', async () => {
  const { host, done } = await setup((f) => {
    f.capabilities = { tools: {}, resources: {} };
    f.instructions = 'Use echo for everything.';
    f.handlers.set('resources/list', () => ({ resources: [{ uri: 'file:///a', name: 'a' }], ttlMs: 0, cacheScope: 'private' }));
  });
  try {
    const provider = host.resourceServers.get('fx');
    assert.ok(provider);
    const listed = await provider.request({ method: 'resources/list' }, execOf());
    assert.deepEqual(listed.resources.map((r: any) => r.uri), ['file:///a']);
    const text = host.sections[0].text();
    assert.match(text, /### MCP server: fx/);
    assert.match(text, /Use echo for everything\./);
  } finally { await done(); }
});

test('skips a server that mcp-manager already runs, and says why', async () => {
  const host = new FakeHost();
  const fixture = new HttpFixture();
  fixture.tools = [echoTool];
  await fixture.start();
  host.services.mcpManager = {
    list: () => [{ name: 'other', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 0 } }],
    config: { servers: volatile({ other: { transport: 'streamable-http', url: fixture.url, enabled: true } }) },
  };
  try {
    await apply(host as never, { servers: volatile({ fx: { transport: 'streamable-http', url: fixture.url } }), listen: true, skills: true } as never);
    assert.deepEqual(host.live(), []);
    assert.equal(fixture.requests.length, 0, 'never connects');
    assert.ok(host.logs.some((l) => l.level === 'warn' && /mcp-manager server "other"/.test(l.message)));
  } finally {
    await host.dispose();
    await fixture.close();
  }
});

test('starts the server once mcp-manager disables its copy', async () => {
  const host = new FakeHost();
  const fixture = new HttpFixture();
  fixture.tools = [echoTool];
  await fixture.start();
  let state = 'connected';
  host.services.mcpManager = {
    list: () => [{ name: 'fx', configured: true, status: { state } }],
    config: { servers: volatile({}) },
  };
  try {
    await apply(host as never, { servers: volatile({ fx: { transport: 'streamable-http', url: fixture.url } }), listen: true, skills: true } as never);
    assert.deepEqual(host.live(), []);
    state = 'disabled';
    host.emit('mcp-manager/status', 'fx', { state: 'disabled' });
    await waitFor(() => host.live().length === 1);
  } finally {
    await host.dispose();
    await fixture.close();
  }
});

test('disposal unregisters every tool and closes the listen stream', async () => {
  const { host, fixture, done } = await setup((f) => { f.tools = [echoTool]; f.capabilities = { tools: { listChanged: true } }; });
  await waitFor(() => fixture.openStreams === 1);
  await host.dispose();
  assert.deepEqual(host.live(), []);
  await waitFor(() => fixture.openStreams === 0);
  await done();
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
