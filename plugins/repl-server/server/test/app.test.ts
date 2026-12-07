// hook-allow: localhost-only test fetch, no external egress
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import test from 'node:test';
import type { AddressInfo } from 'node:net';

import { createApp, type AppOptions, type McpContext } from '../src/app.ts';
import { JsonRpcDispatcher } from '../src/mcp/jsonrpc.ts';
import { createMethodTable } from '../src/mcp/methods.ts';
import { TransportSessionRegistry } from '../src/sessions/transport.ts';
import { McpTaskStore, ownerOf } from '../src/tasks/mcp-tasks.ts';
import { OAuthStore } from '../src/auth/oauth.ts';
import type { Catalog, ExecutionGateway } from '../src/ports.ts';

const gateway: ExecutionGateway = {
  runScript: async () => ({ content: '<repl-output eval="1"></repl-output>', isError: false }),
  dispatchScript: async () => ({ taskId: 't_test', evalId: 1, runId: 'run_test' }),
  waitTasks: async () => ({ ok: true, events: [], pending: 0 }),
  getTask: async () => null,
  cancelTask: async () => false,
  destroyOwner: async () => undefined,
  destroyTransport: async () => undefined,
};

const catalog: Catalog = { snapshot: () => ({ revision: 1, tools: [] }) };

function dispatcher(): JsonRpcDispatcher<McpContext> {
  const d = new JsonRpcDispatcher<McpContext>();
  d.register('server/discover', () => ({
    resultType: 'complete',
    supportedVersions: ['2026-07-28'],
    capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } },
  }));
  d.register('initialize', () => ({ protocolVersion: '2025-11-25', capabilities: { tools: {} } }));
  d.register('tools/list', () => ({ tools: [] }));
  d.register('tools/call', (_params, context) => context.identity);
  return d;
}

async function listen(options: {
  gateway?: ExecutionGateway;
  tasks?: McpTaskStore;
  sessions?: TransportSessionRegistry;
  dispatcher?: JsonRpcDispatcher<McpContext>;
  identity?: AppOptions['identity'];
  allowedHosts?: AppOptions['allowedHosts'];
  onSessionActivity?: AppOptions['onSessionActivity'];
  frames?: AppOptions['frames'];
  oauth?: AppOptions['oauth'];
} = {}): Promise<{ server: ReturnType<typeof createApp>; base: string }> {
  const server = createApp({
    identity: options.identity ?? { mode: 'loose', bindings: { findByTokenHash: async () => null } },
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
    ...(options.onSessionActivity === undefined ? {} : { onSessionActivity: options.onSessionActivity }),
    ...(options.frames === undefined ? {} : { frames: options.frames }),
    ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    sessions: options.sessions ?? new TransportSessionRegistry(),
    gateway: options.gateway ?? gateway,
    catalog,
    tasks: options.tasks ?? new McpTaskStore(),
    dispatcher: options.dispatcher ?? dispatcher(),
    log: () => undefined,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');
  return { server, base: `http://127.0.0.1:${(address as AddressInfo).port}` };
}

/** Raw `node:http` request so a non-local `Host` header can be sent. */
function rawRequest(
  base: string,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; text: string }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk as Buffer)));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

async function rpc(base: string, body: unknown, session?: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...headers,
      ...(session === undefined ? {} : { 'mcp-session-id': session }),
    },
    body: JSON.stringify(body),
  });
}

test('health reports ok', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { ok: boolean }).ok, true);
});

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'legacy', version: '1' } },
};

test('a modern request without a session header gets no session header and opens no transport session', async (t) => {
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({ sessions });
  t.after(() => server.close());

  const discover = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'server/discover' });
  assert.equal(discover.status, 200);
  assert.equal(discover.headers.get('mcp-session-id'), null);

  const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('mcp-session-id'), null);
  assert.deepEqual(await list.json(), { jsonrpc: '2.0', id: 2, result: { tools: [] } });

  // A notification answers 202, also without a session header.
  const note = await rpc(base, { jsonrpc: '2.0', method: 'notifications/cancelled', params: {} });
  assert.equal(note.status, 202);
  assert.equal(note.headers.get('mcp-session-id'), null);

  assert.equal(sessions.size, 0);
});

test('an empty session header counts as absent', async (t) => {
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({ sessions });
  t.after(() => server.close());
  const response = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, '');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.equal(sessions.size, 0);
});

test('legacy initialize opens an implicit session and later requests reuse it', async (t) => {
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({ sessions });
  t.after(() => server.close());

  const init = await rpc(base, INITIALIZE);
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id') ?? '';
  assert.match(session, /^mcp_[0-9a-f]{32}$/);
  assert.equal(sessions.list()[0]?.mode, 'legacy');

  const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('mcp-session-id'), session);

  const note = await rpc(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, session);
  assert.equal(note.status, 202);
  assert.equal(note.headers.get('mcp-session-id'), session);
  assert.equal(sessions.size, 1);
});

/** Strict identity whose OAuth token may or may not carry a binding. */
function strictOAuthIdentity(): AppOptions['identity'] {
  return {
    mode: 'strict',
    bindings: { findByTokenHash: async () => null },
    oauth: {
      inspect: (token: string) =>
        token === 'at_bound'
          ? { clientId: 'oauth-client', bindingId: 'cb_oauth' }
          : token === 'at_free'
            ? { clientId: 'oauth-client', bindingId: null }
            : undefined,
      lookupBinding: (id: string) => (id === 'cb_oauth' ? { id } : null),
    },
  };
}

test('strict mode rejects an unbound modern request with 403 and says how to bind', async (t) => {
  const { server, base } = await listen({ identity: strictOAuthIdentity() });
  t.after(() => server.close());

  const response = await rpc(
    base,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_script', arguments: {} } },
    undefined,
    { authorization: 'Bearer at_free' },
  );
  assert.equal(response.status, 403);
  assert.equal(response.headers.get('mcp-session-id'), null);
  assert.match(response.headers.get('www-authenticate') ?? '', /^Bearer error="insufficient_scope"/);
  const body = (await response.json()) as { error: { code: string; reason: string; message: string } };
  assert.equal(body.error.code, 'FORBIDDEN');
  assert.equal(body.error.reason, 'unbound_client');
  assert.match(body.error.message, /binding/);
});

test('strict mode: a bound modern task created by one request resolves from the next', async (t) => {
  let next = 0;
  const tasks = new McpTaskStore({ idFactory: () => `t_${(next += 1)}` });
  const taskDispatcher = new JsonRpcDispatcher<McpContext>();
  taskDispatcher.register('tools/call', (_params, context) =>
    context.tasks.create(ownerOf(context.identity), 'ev_1'),
  );
  taskDispatcher.register('tasks/get', (params, context) =>
    context.tasks.resolve(ownerOf(context.identity), String((params as { taskId?: unknown }).taskId)),
  );
  const { server, base } = await listen({ tasks, dispatcher: taskDispatcher, identity: strictOAuthIdentity() });
  t.after(() => server.close());
  const auth = { authorization: 'Bearer at_bound' };

  const created = await rpc(
    base,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_script', arguments: {} } },
    undefined,
    auth,
  );
  assert.equal(created.headers.get('mcp-session-id'), null);
  const taskId = ((await created.json()) as { result: { taskId: string } }).result.taskId;
  assert.equal(tasks.get(taskId)?.owner, 'cb_oauth');

  const polled = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId } }, undefined, auth);
  const body = (await polled.json()) as { result?: { evalTaskId: string }; error?: unknown };
  assert.equal(body.error, undefined);
  assert.equal(body.result?.evalTaskId, 'ev_1');
});

test('loose mode: unbound modern requests share an owner key derived from the credential and client name', async (t) => {
  const { server, base } = await listen({
    identity: { mode: 'loose', globalToken: 'global-secret', bindings: { findByTokenHash: async () => null } },
  });
  t.after(() => server.close());

  const call = async (id: number, clientName: string, headers: Record<string, string> = {}) => {
    const response = await rpc(
      base,
      {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: {
          name: 'run_script',
          arguments: {},
          _meta: { 'io.modelcontextprotocol/clientInfo': { name: clientName, version: String(id) } },
        },
      },
      undefined,
      headers,
    );
    assert.equal(response.headers.get('mcp-session-id'), null);
    return ((await response.json()) as { result: { mcp: string; binding: string | null } }).result;
  };

  const first = await call(1, 'claude-code');
  const second = await call(2, 'claude-code');
  assert.match(first.mcp, /^ck_[0-9a-f]{32}$/);
  assert.equal(second.mcp, first.mcp);
  assert.equal(first.binding, null);

  assert.notEqual((await call(3, 'kiro')).mcp, first.mcp);
  const global = await call(4, 'claude-code', { authorization: 'Bearer global-secret' });
  assert.notEqual(global.mcp, first.mcp);
  assert.ok(!global.mcp.includes('global-secret'));
});

test('loose mode: an unbound modern task created by one request resolves from the next', async (t) => {
  let next = 0;
  const tasks = new McpTaskStore({ idFactory: () => `t_${(next += 1)}` });
  const taskDispatcher = new JsonRpcDispatcher<McpContext>();
  taskDispatcher.register('tools/call', (_params, context) =>
    context.tasks.create(ownerOf(context.identity), 'ev_1'),
  );
  taskDispatcher.register('tasks/get', (params, context) =>
    context.tasks.resolve(ownerOf(context.identity), String((params as { taskId?: unknown }).taskId)),
  );
  const { server, base } = await listen({ tasks, dispatcher: taskDispatcher });
  t.after(() => server.close());

  const meta = { 'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.327' } };
  const created = await rpc(base, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'run_script', arguments: {}, _meta: meta },
  });
  const taskId = ((await created.json()) as { result: { taskId: string } }).result.taskId;

  const polled = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tasks/get', params: { taskId, _meta: meta } });
  const body = (await polled.json()) as { result?: { evalTaskId: string }; error?: unknown };
  assert.equal(body.error, undefined);
  assert.equal(body.result?.evalTaskId, 'ev_1');

  // Another unbound client name is a different owner and cannot see the task.
  const foreign = await rpc(base, {
    jsonrpc: '2.0',
    id: 3,
    method: 'tasks/get',
    params: { taskId, _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'other' } } },
  });
  assert.ok(((await foreign.json()) as { error?: unknown }).error !== undefined);
});

test('a bound modern request keeps the binding as owner', async (t) => {
  const { server, base } = await listen({
    identity: { mode: 'loose', bindings: { findByTokenHash: async () => ({ id: 'cb_bound' }) } },
  });
  t.after(() => server.close());
  const response = await rpc(
    base,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_script', arguments: {} } },
    undefined,
    { authorization: 'Bearer client-token' },
  );
  assert.equal(response.headers.get('mcp-session-id'), null);
  const identity = ((await response.json()) as { result: Parameters<typeof ownerOf>[0] }).result;
  assert.equal(ownerOf(identity), 'cb_bound');
  assert.match(identity.mcp, /^ck_[0-9a-f]{32}$/);
});

test('the protocol version is accepted from the MCP-Protocol-Version header or from _meta', async (t) => {
  const realDispatcher = createMethodTable<McpContext>({ toolsList: () => ({ tools: [] }) });
  const { server, base } = await listen({ dispatcher: realDispatcher });
  t.after(() => server.close());

  const viaHeader = await rpc(
    base,
    { jsonrpc: '2.0', id: 1, method: 'server/discover' },
    undefined,
    { 'mcp-protocol-version': '2026-07-28' },
  );
  const headerBody = (await viaHeader.json()) as { result?: { supportedVersions: string[] } };
  assert.deepEqual(headerBody.result?.supportedVersions, ['2026-07-28']);
  assert.equal(viaHeader.headers.get('mcp-session-id'), null);

  const viaMeta = await rpc(base, {
    jsonrpc: '2.0',
    id: 2,
    method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
  });
  const metaBody = (await viaMeta.json()) as { result?: { supportedVersions: string[] } };
  assert.deepEqual(metaBody.result?.supportedVersions, ['2026-07-28']);

  const listed = await rpc(
    base,
    { jsonrpc: '2.0', id: 3, method: 'tools/list' },
    undefined,
    { 'mcp-protocol-version': '2026-07-28' },
  );
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('mcp-session-id'), null);

  // The legacy revision is a supported header value too (sent after initialize).
  const legacyHeader = await rpc(
    base,
    { jsonrpc: '2.0', id: 4, method: 'tools/list' },
    undefined,
    { 'mcp-protocol-version': '2025-11-25' },
  );
  assert.equal(legacyHeader.status, 200);

  // A header naming a revision this server does not speak is a 400.
  const unsupported = await rpc(
    base,
    { jsonrpc: '2.0', id: 5, method: 'tools/list' },
    undefined,
    { 'mcp-protocol-version': '1999-01-01' },
  );
  assert.equal(unsupported.status, 400);
  const unsupportedBody = (await unsupported.json()) as {
    error: { code: string; supportedVersions: string[] };
  };
  assert.equal(unsupportedBody.error.code, 'UNSUPPORTED_PROTOCOL_VERSION');
  assert.deepEqual(unsupportedBody.error.supportedVersions, [
    '2024-11-05',
    '2025-03-26',
    '2025-06-18',
    '2025-11-25',
    '2026-07-28',
  ]);

  // No header at all is still accepted.
  const none = await rpc(base, { jsonrpc: '2.0', id: 6, method: 'tools/list' });
  assert.equal(none.status, 200);
});

test('a legacy session keeps working when later requests carry the client\'s own known revision', async (t) => {
  const realDispatcher = createMethodTable<McpContext>({ toolsList: () => ({ tools: [] }) });
  const { server, base } = await listen({ dispatcher: realDispatcher });
  t.after(() => server.close());

  // The client asked for 2025-06-18 and keeps sending it, although the server answered 2025-11-25.
  const init = await rpc(
    base,
    { ...INITIALIZE, params: { ...INITIALIZE.params, protocolVersion: '2025-06-18' } },
    undefined,
    { 'mcp-protocol-version': '2025-06-18' },
  );
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id') ?? '';
  const headers = { 'mcp-protocol-version': '2025-06-18' };

  const initialized = await rpc(base, { jsonrpc: '2.0', method: 'notifications/initialized' }, session, headers);
  assert.equal(initialized.status, 202);
  const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session, headers);
  assert.equal(list.status, 200);

  for (const known of ['2024-11-05', '2025-03-26']) {
    const response = await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, session, {
      'mcp-protocol-version': known,
    });
    assert.equal(response.status, 200, known);
  }
});

test('unknown MCP-Protocol-Version values are refused: past, future and malformed', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  for (const value of ['1999-01-01', 'not-a-date', '2099-01-01', '2025-6-18']) {
    const response = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, {
      'mcp-protocol-version': value,
    });
    assert.equal(response.status, 400, value);
  }
});

test('an unsupported MCP-Protocol-Version on a legacy session request is refused', async (t) => {
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({ sessions });
  t.after(() => server.close());
  const session = (await rpc(base, INITIALIZE)).headers.get('mcp-session-id') ?? '';
  const response = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session, {
    'mcp-protocol-version': 'garbage',
  });
  assert.equal(response.status, 400);
  assert.equal(
    ((await response.json()) as { error: { code: string } }).error.code,
    'UNSUPPORTED_PROTOCOL_VERSION',
  );
});

test('server/discover is exempt from the MCP-Protocol-Version check; the _meta pin still decides', async (t) => {
  const realDispatcher = createMethodTable<McpContext>({ toolsList: () => ({ tools: [] }) });
  const { server, base } = await listen({ dispatcher: realDispatcher });
  t.after(() => server.close());
  const future = { 'mcp-protocol-version': '2099-01-01' };

  // A client probing with a future revision gets a JSON-RPC answer, not an HTTP 400.
  const probe = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'server/discover' }, undefined, future);
  assert.equal(probe.status, 200);
  const probeBody = (await probe.json()) as { jsonrpc: string; result?: { supportedVersions: string[] } };
  assert.equal(probeBody.jsonrpc, '2.0');
  assert.deepEqual(probeBody.result?.supportedVersions, ['2026-07-28']);

  // An unsupported _meta pin is still refused the JSON-RPC way, header or not.
  const pinned = await rpc(
    base,
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'server/discover',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' } },
    },
    undefined,
    future,
  );
  assert.equal(pinned.status, 200);
  const pinnedBody = (await pinned.json()) as { error?: { code: number; data?: { supportedVersions?: string[] } } };
  assert.equal(pinnedBody.error?.code, -32600);
  assert.deepEqual(pinnedBody.error?.data?.supportedVersions, ['2026-07-28']);

  // Other methods keep the header check.
  const list = await rpc(base, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, undefined, future);
  assert.equal(list.status, 400);
});

test('initialize is exempt from the MCP-Protocol-Version check and still negotiates', async (t) => {
  const realDispatcher = createMethodTable<McpContext>({ toolsList: () => ({ tools: [] }) });
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({ sessions, dispatcher: realDispatcher });
  t.after(() => server.close());

  // An older client may send its own revision on initialize itself.
  const response = await rpc(
    base,
    { ...INITIALIZE, params: { ...INITIALIZE.params, protocolVersion: '2025-06-18' } },
    undefined,
    { 'mcp-protocol-version': '2025-06-18' },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get('mcp-session-id') ?? '', /^mcp_/);
  const body = (await response.json()) as { result: { protocolVersion: string } };
  assert.equal(body.result.protocolVersion, '2025-11-25', 'falls back to the latest legacy revision');
  assert.equal(sessions.size, 1);
});

test('strict mode: an unauthenticated initialize opens no transport session (probe C)', async (t) => {
  const sessions = new TransportSessionRegistry();
  const { server, base } = await listen({
    sessions,
    identity: { mode: 'strict', bindings: { findByTokenHash: async () => null } },
  });
  t.after(() => server.close());

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await rpc(base, INITIALIZE);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('mcp-session-id'), null);
  }
  assert.equal(sessions.size, 0);

  const badToken = await rpc(base, INITIALIZE, undefined, { authorization: 'Bearer nope' });
  assert.equal(badToken.status, 401);
  assert.equal(sessions.size, 0);
});

test('the transport session registry is capped and refuses initialize when full', async (t) => {
  const sessions = new TransportSessionRegistry({ maxSessions: 2 });
  const { server, base } = await listen({ sessions });
  t.after(() => server.close());

  assert.equal((await rpc(base, INITIALIZE)).status, 200);
  const second = await rpc(base, INITIALIZE);
  assert.equal(second.status, 200);
  const third = await rpc(base, INITIALIZE);
  assert.equal(third.status, 503);
  assert.equal(((await third.json()) as { error: { code: string } }).error.code, 'TOO_MANY_SESSIONS');
  assert.equal(third.headers.get('mcp-session-id'), null);
  assert.equal(sessions.size, 2);

  // Freeing a slot lets the next initialize in; existing sessions keep working.
  const freed = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'mcp-session-id': second.headers.get('mcp-session-id') ?? '' },
  });
  assert.equal(freed.status, 204);
  assert.equal((await rpc(base, INITIALIZE)).status, 200);
});

test('DELETE /mcp treats an empty Mcp-Session-Id like a missing one', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const response = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': '' } });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'MISSING_SESSION');
});

test('session activity is reported for legacy transport sessions only', async (t) => {
  const seen: string[] = [];
  const { server, base } = await listen({ onSessionActivity: (transportId) => seen.push(transportId) });
  t.after(() => server.close());

  await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(seen, [], 'modern requests do not touch the per-session activity map');

  const init = await rpc(base, INITIALIZE);
  const session = init.headers.get('mcp-session-id') ?? '';
  await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.deepEqual(seen, [session, session]);
});

test('protocol frames pair by a server-side request id, not the client JSON-RPC id', async (t) => {
  const inputs: Array<{ dir: 'in' | 'out'; rid: unknown; id: unknown; mcp: unknown }> = [];
  const { server, base } = await listen({
    frames: {
      recordIn: (input) => inputs.push({ dir: 'in', rid: input['rid'], id: input['id'], mcp: input['mcp'] }),
      recordOut: (input) => inputs.push({ dir: 'out', rid: input['rid'], id: input['id'], mcp: input['mcp'] }),
    },
  });
  t.after(() => server.close());

  // Two modern requests with the same client key and the same JSON-RPC id.
  await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' });

  assert.equal(inputs.length, 4);
  const [in1, out1, in2, out2] = inputs;
  assert.equal(in1?.mcp, in2?.mcp, 'same client key');
  assert.equal(in1?.id, in2?.id, 'same JSON-RPC id');
  assert.match(String(in1?.rid), /^[0-9a-f-]{36}$/);
  assert.equal(out1?.rid, in1?.rid);
  assert.equal(out2?.rid, in2?.rid);
  assert.notEqual(in1?.rid, in2?.rid);
});

test('strict mode: a refreshed OAuth token that has no binding is still refused with 403', async (t) => {
  const store = new OAuthStore();
  const { server, base } = await listen({
    identity: {
      mode: 'strict',
      bindings: { findByTokenHash: async () => null },
      oauth: { inspect: (token) => store.inspect(token), lookupBinding: () => null },
    },
    oauth: { store, baseUrl: 'http://127.0.0.1:8787' },
  });
  t.after(() => server.close());

  // A grant issued before binding became mandatory carries no binding.
  const clientId = store.register({ clientName: 'old', redirectUris: ['http://127.0.0.1:1/cb'] }).clientId;
  const issued = store.issueTokens(clientId, null);
  const refreshed = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: issued.refreshToken }).toString(),
  });
  assert.equal(refreshed.status, 200);
  const accessToken = ((await refreshed.json()) as { access_token: string }).access_token;
  assert.notEqual(accessToken, issued.accessToken);

  const call = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined, {
    authorization: `Bearer ${accessToken}`,
  });
  assert.equal(call.status, 403);
  assert.match(call.headers.get('www-authenticate') ?? '', /^Bearer error="insufficient_scope", .*resource_metadata="/);
  assert.equal(((await call.json()) as { error: { reason: string } }).error.reason, 'unbound_client');
});

test('_meta clientInfo is split into clientName and clientVersion on the identity', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const withVersion = await rpc(base, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'run_script',
      arguments: {},
      _meta: {
        'io.modelcontextprotocol/clientInfo': { name: 'claude-code', version: '2.1.327' },
      },
    },
  });
  const full = (await withVersion.json()) as {
    result: { client: string; clientName: string; clientVersion: string };
  };
  assert.equal(full.result.client, 'claude-code/2.1.327');
  assert.equal(full.result.clientName, 'claude-code');
  assert.equal(full.result.clientVersion, '2.1.327');

  const nameOnly = await rpc(base, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'run_script', arguments: {}, clientInfo: { name: 'probe' } },
  });
  const partial = (await nameOnly.json()) as {
    result: { client: string; clientName: string; clientVersion: string };
  };
  assert.equal(partial.result.client, 'probe');
  assert.equal(partial.result.clientName, 'probe');
  assert.equal(partial.result.clientVersion, '');
});

test('a Kiro binding vetoes a declared tasks capability; other agents keep it', async (t) => {
  const contextDispatcher = new JsonRpcDispatcher<McpContext>();
  contextDispatcher.register('tools/call', (_params, context) => ({
    identity: context.identity,
    tasksDeclared: context.tasksDeclared,
  }));
  const params = {
    name: 'run_script',
    arguments: {},
    _meta: {
      'io.modelcontextprotocol/clientCapabilities': {
        extensions: { 'io.modelcontextprotocol/tasks': {} },
      },
    },
  };

  async function call(agent: 'kiro' | 'claude-code') {
    const { server, base } = await listen({
      dispatcher: contextDispatcher,
      identity: {
        mode: 'loose',
        bindings: { findByTokenHash: async () => ({ id: `cb_${agent}`, agent }) },
      },
    });
    t.after(() => server.close());
    const response = await rpc(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params },
      undefined,
      { authorization: 'Bearer client-token' },
    );
    return (await response.json()) as {
      result: { identity: { agent: string | null }; tasksDeclared: boolean };
    };
  }

  const kiro = await call('kiro');
  assert.equal(kiro.result.identity.agent, 'kiro');
  assert.equal(kiro.result.tasksDeclared, false, 'Kiro keeps the complete-result path');

  const claude = await call('claude-code');
  assert.equal(claude.result.identity.agent, 'claude-code');
  assert.equal(claude.result.tasksDeclared, true);
});

test('an unknown session header is rejected', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const response = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'mcp_00000000000000000000000000000000');
  assert.equal(response.status, 404);
});

test('a legacy session keeps serving later requests with the same id', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const init = await rpc(base, INITIALIZE);
  assert.equal(init.status, 200);
  const session = init.headers.get('mcp-session-id');
  assert.match(session ?? '', /^mcp_[0-9a-f]{32}$/);

  const list = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session ?? '');
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { jsonrpc: '2.0', id: 2, result: { tools: [] } });
});

test('an unknown token is rejected even in loose mode', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer nope' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
  });
  assert.equal(response.status, 401);
});

test('DELETE closes the session and a later request 404s', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const init = await rpc(base, INITIALIZE);
  const session = init.headers.get('mcp-session-id') ?? '';
  assert.match(session, /^mcp_/);
  const deleted = await fetch(`${base}/mcp`, { method: 'DELETE', headers: { 'mcp-session-id': session } });
  assert.equal(deleted.status, 204);
  const afterDelete = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal(afterDelete.status, 404);
});

test('GET /mcp is 405', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());
  const response = await fetch(`${base}/mcp`);
  assert.equal(response.status, 405);
});

test('/health and /mcp reject a non-local Host header with 403', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const port = new URL(base).port;
  const health = await rawRequest(base, '/health', { headers: { host: `evil.example:${port}` } });
  assert.equal(health.status, 403);
  assert.equal((JSON.parse(health.text) as { error: { code: string } }).error.code, 'FORBIDDEN_HOST');

  const mcp = await rawRequest(base, '/mcp', {
    method: 'POST',
    headers: { host: `evil.example:${port}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(mcp.status, 403);

  // A local host with a port is still accepted (the port is stripped).
  const local = await rawRequest(base, '/health', { headers: { host: `localhost:${port}` } });
  assert.equal(local.status, 200);
});

test('a custom allowedHosts list admits the tailnet name for /health and /mcp', async (t) => {
  const { server, base } = await listen({
    allowedHosts: ['*.ts.net', '127.0.0.1', 'localhost'],
  });
  t.after(() => server.close());

  const port = new URL(base).port;
  const tailnetHost = `sh-mac.tail27b036.ts.net:${port}`;
  const health = await rawRequest(base, '/health', { headers: { host: tailnetHost } });
  assert.equal(health.status, 200);

  const discover = await rawRequest(base, '/mcp', {
    method: 'POST',
    headers: { host: tailnetHost, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover' }),
  });
  assert.equal(discover.status, 200);

  const evil = await rawRequest(base, '/health', { headers: { host: `evil.example:${port}` } });
  assert.equal(evil.status, 403);
});

test('DELETE /mcp destroys the transport scope', async (t) => {
  const destroyed: string[] = [];
  const scopedGateway: ExecutionGateway = {
    ...gateway,
    destroyTransport: async (transportId: string) => {
      destroyed.push(transportId);
    },
  };

  const { server, base } = await listen({ gateway: scopedGateway });
  t.after(() => server.close());

  const init = await rpc(base, INITIALIZE);
  const session = init.headers.get('mcp-session-id') ?? '';
  assert.match(session, /^mcp_/);
  const deleted = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'mcp-session-id': session },
  });
  assert.equal(deleted.status, 204);
  assert.deepEqual(destroyed, [session]);

  const afterDelete = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal(afterDelete.status, 404);
});

test('idle transport expiry runs the same transport cascade', async (t) => {
  const destroyed: string[] = [];
  const scopedGateway: ExecutionGateway = {
    ...gateway,
    destroyTransport: async (transportId: string) => {
      destroyed.push(transportId);
    },
  };

  const { server, base } = await listen({
    gateway: scopedGateway,
    sessions: new TransportSessionRegistry({ idleMs: 10 }),
  });
  t.after(() => server.close());

  const init = await rpc(base, INITIALIZE);
  const session = init.headers.get('mcp-session-id') ?? '';
  assert.match(session, /^mcp_/);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const expired = await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, session);
  assert.equal(expired.status, 404);
  assert.deepEqual(destroyed, [session]);
});

test('DELETE /mcp keeps tasks owned by a binding', async (t) => {
  let next = 0;
  const tasks = new McpTaskStore({ idFactory: () => `t_${(next += 1)}` });
  const boundDispatcher = new JsonRpcDispatcher<McpContext>();
  boundDispatcher.register('initialize', () => ({ protocolVersion: '2025-11-25', capabilities: { tools: {} } }));
  boundDispatcher.register('tools/call', (_params, context) =>
    context.tasks.create(ownerOf(context.identity), `ev_${context.identity.mcp}`),
  );

  const { server, base } = await listen({
    tasks,
    dispatcher: boundDispatcher,
    identity: { mode: 'loose', bindings: { findByTokenHash: async () => ({ id: 'cb_bound' }) } },
  });
  t.after(() => server.close());

  const auth = { authorization: 'Bearer client-token' };
  const createTask = async (
    id: number,
    headers: Record<string, string> = auth,
  ): Promise<{ session: string; taskId: string }> => {
    // Each task comes from its own legacy transport session.
    const init = await rpc(base, INITIALIZE, undefined, headers);
    const session = init.headers.get('mcp-session-id') ?? '';
    assert.match(session, /^mcp_/);
    const response = await rpc(
      base,
      { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'run_script', arguments: {} } },
      session,
      headers,
    );
    const body = (await response.json()) as { result: { taskId: string } };
    return { session, taskId: body.result.taskId };
  };

  const first = await createTask(1);
  const second = await createTask(2);
  assert.equal(tasks.resolve('cb_bound', first.taskId).owner, 'cb_bound');

  const deleted = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'mcp-session-id': first.session, ...auth },
  });
  assert.equal(deleted.status, 204);

  // Both transports created tasks under the same binding; neither is dropped
  // by DELETE /mcp, which only tears down unbound execution sessions.
  assert.equal(tasks.resolve('cb_bound', first.taskId).evalTaskId, `ev_${first.session}`);
  assert.equal(tasks.resolve('cb_bound', second.taskId).evalTaskId, `ev_${second.session}`);

  // An unbound task's owner is its transport, so that transport's DELETE
  // removes the mapping.
  const unbound = await createTask(3, {});
  assert.equal(tasks.get(unbound.taskId)?.owner, unbound.session);
  const unboundDeleted = await fetch(`${base}/mcp`, {
    method: 'DELETE',
    headers: { 'mcp-session-id': unbound.session },
  });
  assert.equal(unboundDeleted.status, 204);
  assert.equal(tasks.get(unbound.taskId), undefined);
});

test('server/discover rejects an unsupported pinned protocol version over HTTP', async (t) => {
  const realDispatcher = createMethodTable<McpContext>({ toolsList: () => ({ tools: [] }) });
  const { server, base } = await listen({ dispatcher: realDispatcher });
  t.after(() => server.close());

  const unsupported = await rpc(base, {
    jsonrpc: '2.0',
    id: 7,
    method: 'server/discover',
    params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' },
    },
  });
  assert.equal(unsupported.status, 200);
  const body = (await unsupported.json()) as {
    error?: { code: number; data?: unknown };
  };
  assert.equal(body.error?.code, -32600);
  assert.deepEqual(body.error?.data, { supportedVersions: ['2026-07-28'] });

  const accepted = await rpc(base, {
    jsonrpc: '2.0',
    id: 8,
    method: 'server/discover',
    params: {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' },
    },
  });
  const acceptedBody = (await accepted.json()) as { result?: { supportedVersions: string[] } };
  assert.deepEqual(acceptedBody.result?.supportedVersions, ['2026-07-28']);

  const missing = await rpc(base, { jsonrpc: '2.0', id: 9, method: 'server/discover', params: {} });
  const missingBody = (await missing.json()) as { result?: { supportedVersions: string[] } };
  assert.deepEqual(missingBody.result?.supportedVersions, ['2026-07-28']);
});
