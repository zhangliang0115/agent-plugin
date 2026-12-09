import { test } from 'node:test';
import assert from 'node:assert/strict';

import { HttpFixture, RpcError } from './fixture/http-fixture.ts';
import { McpConnection, TASKS_EXTENSION_ID } from '../src/index.ts';
import type { ElicitRequestParams, ElicitResult, ToolEvent } from '../src/index.ts';
import { normalizeEntry } from '../src/server-entry.ts';

async function withFixture(setup: (f: HttpFixture) => void, body: (f: HttpFixture, c: McpConnection) => Promise<void>, options: {
  elicit?: (p: ElicitRequestParams) => Promise<ElicitResult>;
  toolCallTimeoutMs?: number;
  onToolsChanged?: () => void;
  onEvent?: (e: ToolEvent) => void;
} = {}): Promise<void> {
  const fixture = new HttpFixture();
  setup(fixture);
  await fixture.start();
  const connection = new McpConnection({
    name: 'fx',
    entry: normalizeEntry('fx', { transport: 'streamable-http', url: fixture.url, headers: { Authorization: 'Bearer test-token' }, toolCallTimeoutMs: options.toolCallTimeoutMs ?? 5000 }),
    clientInfo: { name: 'mcp-client-test', version: '0.0.0' },
    ...(options.elicit ? { elicit: options.elicit } : {}),
    ...(options.onToolsChanged ? { onToolsChanged: options.onToolsChanged } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  });
  try {
    await connection.connect();
    await body(fixture, connection);
  } finally {
    await connection.close();
    await fixture.close();
  }
}

const echoTool = { name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } };

test('negotiates 2026-07-28 with server/discover first and per-request _meta', async () => {
  await withFixture((f) => { f.tools = [echoTool]; }, async (f, c) => {
    assert.equal(f.requests[0]!.method, 'server/discover');
    const discover = f.requests[0]!;
    assert.equal(discover.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(discover.headers['mcp-method'], 'server/discover');
    assert.equal(discover.headers.authorization, 'Bearer test-token');
    const meta = discover.params._meta;
    assert.equal(meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    assert.equal(meta['io.modelcontextprotocol/clientInfo'].name, 'mcp-client-test');
    const caps = meta['io.modelcontextprotocol/clientCapabilities'];
    assert.deepEqual(caps.elicitation, { form: {} });
    assert.deepEqual(caps.extensions[TASKS_EXTENSION_ID], {});
    assert.equal(caps.roots, undefined);
    assert.equal(caps.sampling, undefined);
    assert.equal(c.protocolVersion, '2026-07-28');
    assert.equal(c.era, 'modern');
    await c.listTools();
    const list = f.calls('tools/list')[0]!;
    assert.equal(list.headers['mcp-protocol-version'], '2026-07-28');
    assert.equal(list.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  });
});

test('refuses a server that does not offer 2026-07-28', async () => {
  const fixture = new HttpFixture();
  fixture.handlers.set('server/discover', () => ({ supportedVersions: ['2099-01-01'], capabilities: {}, ttlMs: 0, cacheScope: 'private' }));
  await fixture.start();
  const connection = new McpConnection({
    name: 'fx',
    entry: normalizeEntry('fx', { transport: 'streamable-http', url: fixture.url }),
    clientInfo: { name: 't', version: '0' },
  });
  try {
    await assert.rejects(connection.connect());
  } finally {
    await connection.close();
    await fixture.close();
  }
});

test('serves tools/list from cache within ttlMs and refetches after it', async () => {
  await withFixture((f) => { f.tools = [echoTool]; f.toolsTtlMs = 150; f.toolsScope = 'public'; }, async (f, c) => {
    const first = await c.listTools();
    assert.deepEqual(first.tools.map((t) => t.name), ['echo']);
    assert.equal(first.ttlMs, 150);
    assert.equal(first.cacheScope, 'public');
    await c.listTools();
    assert.equal(f.calls('tools/list').length, 1);
    await new Promise((r) => setTimeout(r, 200));
    await c.listTools();
    assert.equal(f.calls('tools/list').length, 2);
  });
});

test('ttlMs 0 means every list refetches', async () => {
  await withFixture((f) => { f.tools = [echoTool]; f.toolsTtlMs = 0; }, async (f, c) => {
    await c.listTools();
    await c.listTools();
    assert.equal(f.calls('tools/list').length, 2);
  });
});

test('calls a tool and returns the complete result with Mcp-Name header', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => ({ content: [{ type: 'text', text: `echo:${p.arguments.text}` }] }));
  }, async (f, c) => {
    const result = await c.callTool('echo', { text: 'hi' }, { signal: new AbortController().signal });
    assert.deepEqual(result.content, [{ type: 'text', text: 'echo:hi' }]);
    assert.equal(f.calls('tools/call')[0]!.headers['mcp-name'], 'echo');
  });
});

test('polls a task until completed, honouring pollIntervalMs, and returns its result', async () => {
  let polls = 0;
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => ({ resultType: 'task', taskId: 't1', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 20 }));
    f.handlers.set('tasks/get', () => {
      polls += 1;
      return polls < 3
        ? { taskId: 't1', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 20 }
        : { taskId: 't1', status: 'completed', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, result: { content: [{ type: 'text', text: 'done' }] } };
    });
  }, async (f, c) => {
    const events: ToolEvent[] = [];
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    assert.deepEqual(result.content, [{ type: 'text', text: 'done' }]);
    assert.equal(f.calls('tasks/get').length, 3);
    assert.equal(f.calls('tasks/get')[0]!.headers['mcp-name'], 't1');
    assert.ok(events.some((e) => e.kind === 'task-created' && e.taskId === 't1'));
  });
});

test('a task outlives the per-request timeout: polling is bounded only by the caller signal', async () => {
  let started = 0;
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => { started = Date.now(); return { resultType: 'task', taskId: 't2', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 30 }; });
    f.handlers.set('tasks/get', () => (Date.now() - started > 600
      ? { taskId: 't2', status: 'completed', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, result: { content: [{ type: 'text', text: 'late' }] } }
      : { taskId: 't2', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 30 }));
  }, async (_f, c) => {
    // toolCallTimeoutMs is 200 ms here; the task needs over 600 ms.
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal });
    assert.deepEqual(result.content, [{ type: 'text', text: 'late' }]);
  }, { toolCallTimeoutMs: 200 });
});

test('aborting the caller sends tasks/cancel and rejects', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => ({ resultType: 'task', taskId: 't3', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 20 }));
    f.handlers.set('tasks/get', () => ({ taskId: 't3', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 20 }));
    f.handlers.set('tasks/cancel', () => ({}));
  }, async (f, c) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('user stopped')), 120);
    await assert.rejects(c.callTool('echo', {}, { signal: controller.signal }));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(f.calls('tasks/cancel').length, 1);
    assert.equal(f.calls('tasks/cancel')[0]!.params.taskId, 't3');
    assert.equal(f.calls('tasks/cancel')[0]!.headers['mcp-name'], 't3');
  });
});

test('a failed task surfaces its JSON-RPC error', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => ({ resultType: 'task', taskId: 't4', status: 'failed', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, error: { code: -32603, message: 'rate limited' } }));
  }, async (_f, c) => {
    await assert.rejects(c.callTool('echo', {}, { signal: new AbortController().signal }), /rate limited/);
  });
});

test('task input_required asks the user once per key and answers with tasks/update', async () => {
  let state: 'ask' | 'working' | 'done' = 'ask';
  let gets = 0;
  const asked: ElicitRequestParams[] = [];
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => ({ resultType: 'task', taskId: 't5', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 10 }));
    f.handlers.set('tasks/get', () => {
      gets += 1;
      if (state === 'ask') {
        return { taskId: 't5', status: 'input_required', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 10,
          inputRequests: { who: { method: 'elicitation/create', params: { mode: 'form', message: 'Name?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } } } } };
      }
      if (state === 'working') { state = 'done'; return { taskId: 't5', status: 'working', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, pollIntervalMs: 10 }; }
      return { taskId: 't5', status: 'completed', createdAt: 'x', lastUpdatedAt: 'x', ttlMs: null, result: { content: [{ type: 'text', text: 'hello' }] } };
    });
    f.handlers.set('tasks/update', () => { state = 'working'; return {}; });
  }, async (f, c) => {
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal });
    assert.deepEqual(result.content, [{ type: 'text', text: 'hello' }]);
    assert.equal(asked.length, 1);
    const update = f.calls('tasks/update')[0]!;
    assert.deepEqual(update.params.inputResponses, { who: { action: 'accept', content: { name: 'Ada' } } });
    assert.ok(gets >= 2);
  }, {
    elicit: async (p) => {
      asked.push(p);
      await new Promise((r) => setTimeout(r, 40)); // polls continue meanwhile; the key must not be asked twice
      return { action: 'accept', content: { name: 'Ada' } };
    },
  });
});

test('input_required on tools/call asks the user and retries with inputResponses, requestState and a new id', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => {
      if (p.inputResponses === undefined) {
        return { resultType: 'input_required', requestState: 'opaque-1',
          inputRequests: { confirm: { method: 'elicitation/create', params: { mode: 'form', message: 'Proceed?', requestedSchema: { type: 'object', properties: { ok: { type: 'boolean' } } } } } } };
      }
      return { content: [{ type: 'text', text: `ok=${p.inputResponses.confirm.content.ok} state=${p.requestState}` }] };
    });
  }, async (f, c) => {
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal });
    assert.deepEqual(result.content, [{ type: 'text', text: 'ok=true state=opaque-1' }]);
    const calls = f.calls('tools/call');
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0]!.id, calls[1]!.id);
    assert.equal(calls[1]!.params.requestState, 'opaque-1');
  }, { elicit: async () => ({ action: 'accept', content: { ok: true } }) });
});

test('a per-call elicit handler takes precedence over the connection handler', async () => {
  const seen: string[] = [];
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => (p.inputResponses === undefined
      ? { resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: { mode: 'form', message: 'x', requestedSchema: { type: 'object', properties: {} } } } } }
      : { content: [{ type: 'text', text: `action=${p.inputResponses.q.action}` }] }));
  }, async (_f, c) => {
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal, elicit: async () => { seen.push('call'); return { action: 'decline' }; } });
    assert.deepEqual(result.content, [{ type: 'text', text: 'action=decline' }]);
    assert.deepEqual(seen, ['call']);
  }, { elicit: async () => { seen.push('connection'); return { action: 'accept', content: {} }; } });
});

test('without an elicitation handler input_required answers cancel instead of hanging', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', (p) => (p.inputResponses === undefined
      ? { resultType: 'input_required', inputRequests: { q: { method: 'elicitation/create', params: { mode: 'form', message: 'x', requestedSchema: { type: 'object', properties: {} } } } } }
      : { content: [{ type: 'text', text: `action=${p.inputResponses.q.action}` }] }));
  }, async (_f, c) => {
    const result = await c.callTool('echo', {}, { signal: new AbortController().signal });
    assert.deepEqual(result.content, [{ type: 'text', text: 'action=cancel' }]);
  });
});

test('opens subscriptions/listen for advertised list changes and refreshes on notification', async () => {
  let changed = 0;
  await withFixture((f) => {
    f.tools = [echoTool];
    f.capabilities = { tools: { listChanged: true } };
  }, async (f, c) => {
    await c.startListening();
    const listen = f.calls('subscriptions/listen')[0]!;
    assert.deepEqual(listen.params.notifications, { toolsListChanged: true });
    assert.equal(c.subscriptionFilter?.toolsListChanged, true);
    assert.equal(f.notify('notifications/tools/list_changed', 'toolsListChanged'), 1);
    await waitFor(() => changed === 1);
  }, { onToolsChanged: () => { changed += 1; } });
});

test('re-sends subscriptions/listen after an unexpected stream drop', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.capabilities = { tools: { listChanged: true } };
  }, async (f, c) => {
    await c.startListening({ retryDelayMs: 20 });
    assert.equal(f.calls('subscriptions/listen').length, 1);
    f.dropStreams();
    await waitFor(() => f.calls('subscriptions/listen').length === 2);
    await waitFor(() => f.openStreams === 1);
  });
});

test('does not listen when the server advertises no listChanged', async () => {
  await withFixture((f) => { f.tools = [echoTool]; f.capabilities = { tools: {} }; }, async (f, c) => {
    await c.startListening();
    assert.equal(f.calls('subscriptions/listen').length, 0);
  });
});

test('lists and reads skills with digest verification', async () => {
  const body = '---\nname: demo\ndescription: Demo skill\n---\n# Demo\nUse it.\n';
  const { createHash } = await import('node:crypto');
  const digest = `sha256:${createHash('sha256').update(body).digest('hex')}`;
  await withFixture((f) => {
    f.capabilities = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    f.handlers.set('skills/list', () => ({
      skills: [{ uri: 'skill://demo/SKILL.md', frontmatter: { name: 'demo', description: 'Demo skill' }, resources: [{ uri: 'skill://demo/SKILL.md', digest, size: Buffer.byteLength(body) }] }],
      ttlMs: 60000, cacheScope: 'public',
    }));
    f.handlers.set('resources/read', (p) => ({ contents: [{ uri: p.uri, mimeType: 'text/markdown', text: body }], ttlMs: 0, cacheScope: 'public' }));
  }, async (f, c) => {
    assert.equal(c.supportsSkills, true);
    const listing = await c.listSkills();
    assert.deepEqual(listing.map((s) => s.frontmatter.name), ['demo']);
    const file = await c.readSkill(listing[0]!);
    assert.equal(file.verified, true);
    assert.match(file.body ?? '', /# Demo/);
    assert.equal(f.calls('resources/read').length, 1, 'SKILL.md is fetched on demand only');
  });
});

test('rejects a skill file whose digest does not match', async () => {
  await withFixture((f) => {
    f.capabilities = { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } };
    f.handlers.set('skills/list', () => ({
      skills: [{ uri: 'skill://demo/SKILL.md', frontmatter: { name: 'demo', description: 'd' }, resources: [{ uri: 'skill://demo/SKILL.md', digest: `sha256:${'0'.repeat(64)}`, size: 10 }] }],
      ttlMs: 0, cacheScope: 'public',
    }));
    f.handlers.set('resources/read', (p) => ({ contents: [{ uri: p.uri, text: '---\nname: demo\ndescription: d\n---\n' }], ttlMs: 0, cacheScope: 'public' }));
  }, async (_f, c) => {
    const [skill] = await c.listSkills();
    await assert.rejects(c.readSkill(skill!));
  });
});

test('a server without the skills extension lists no skills and gets no skills/list call', async () => {
  await withFixture((f) => { f.capabilities = { tools: {} }; }, async (f, c) => {
    assert.equal(c.supportsSkills, false);
    assert.deepEqual(await c.listSkills(), []);
    assert.equal(f.calls('skills/list').length, 0);
  });
});

test('implements prompts and completion client methods', async () => {
  await withFixture((f) => {
    f.capabilities = { prompts: {}, completions: {} };
    f.handlers.set('prompts/list', () => ({ prompts: [{ name: 'greet' }], ttlMs: 0, cacheScope: 'private' }));
    f.handlers.set('prompts/get', (p) => ({ messages: [{ role: 'user', content: { type: 'text', text: `hi ${p.arguments.who}` } }] }));
    f.handlers.set('completion/complete', () => ({ completion: { values: ['Ada'], hasMore: false } }));
  }, async (_f, c) => {
    assert.deepEqual((await c.listPrompts()).map((p) => p.name), ['greet']);
    const prompt = await c.getPrompt('greet', { who: 'x' });
    assert.equal((prompt.messages[0]!.content as { text: string }).text, 'hi x');
    const done = await c.complete({ ref: { type: 'ref/prompt', name: 'greet' }, argument: { name: 'who', value: 'A' } });
    assert.deepEqual(done.completion.values, ['Ada']);
  });
});

test('surfaces a JSON-RPC error from tools/call', async () => {
  await withFixture((f) => {
    f.tools = [echoTool];
    f.handlers.set('tools/call', () => { throw new RpcError(-32602, 'bad args'); });
  }, async (_f, c) => {
    await assert.rejects(c.callTool('echo', {}, { signal: new AbortController().signal }), /bad args/);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}
