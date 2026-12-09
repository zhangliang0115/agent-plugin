import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { HttpFixture } from '../../core/test/fixture/http-fixture.ts';
import { FakeHost } from './fake-host.ts';
import { apply, Config } from '../src/index.ts';
import { toEntryInput } from '../src/config.ts';

const echoTool = { name: 'echo', inputSchema: { type: 'object' } };

function secret(): string {
  return `s3cr3t-${randomBytes(12).toString('hex')}`;
}

/** `ctx.credentials` as dsh-credentials exposes it: `resolve(ref)` returns `{ value, source }` or `undefined`. */
function credentials(values: Record<string, string>): { resolve(ref: string): Promise<{ value: string; source: string } | undefined>; refs: string[] } {
  const refs: string[] = [];
  return {
    refs,
    resolve: async (ref: string) => {
      refs.push(ref);
      return values[ref] === undefined ? undefined : { value: values[ref]!, source: 'file' };
    },
  };
}

async function start(host: FakeHost, entry: (f: HttpFixture) => Record<string, unknown>, oauth: HttpFixture['oauth']): Promise<{ fixture: HttpFixture; done: () => Promise<void> }> {
  const fixture = new HttpFixture();
  fixture.oauth = oauth;
  fixture.tools = [echoTool];
  fixture.capabilities = { tools: {} };
  fixture.handlers.set('tools/call', () => ({ content: [{ type: 'text', text: 'ok' }] }));
  await fixture.start();
  const servers = { fx: { transport: 'streamable-http', url: fixture.url, ...entry(fixture) } };
  await apply(host as never, { servers: { get: () => servers }, listen: true, skills: true } as never);
  return { fixture, done: async () => { await host.dispose(); await fixture.close(); } };
}

function exec(): any {
  return { signal: new AbortController().signal, agent: { id: 'a' }, callId: 'c' };
}

test('config: an entry without auth reaches core without an auth field', () => {
  const parsed = Config({ servers: { a: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp' } } }) as any;
  const raw = typeof parsed.servers.get === 'function' ? parsed.servers.get() : parsed.servers;
  assert.equal('auth' in toEntryInput(raw.a), false);
});

test('config: auth fields parse and reach core as written', () => {
  const auth = { type: 'client-credentials', clientId: 'cli', issuer: 'https://auth.example.com', scope: 'read', clientSecretRef: 'MY_SECRET' };
  const parsed = Config({ servers: { a: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', auth } } }) as any;
  const raw = typeof parsed.servers.get === 'function' ? parsed.servers.get() : parsed.servers;
  assert.deepEqual(toEntryInput(raw.a).auth, auth);
});

test('config: an unknown auth type is rejected by the schema', () => {
  assert.throws(() => Config({ servers: { a: { transport: 'streamable-http', url: 'https://x/mcp', auth: { type: 'authorization-code', clientId: 'c' } } } }));
});

test('client credentials resolve through ctx.credentials and the tool call carries the token', async () => {
  const host = new FakeHost();
  const value = secret();
  const store = credentials({ FX_SECRET: value });
  host.services.credentials = store;
  const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' } }), { clientId: 'cli', clientSecret: value });
  try {
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
    await host.registered[0]!.def.execute({}, exec());
    assert.deepEqual(store.refs, ['FX_SECRET']);
    assert.equal(fixture.tokenRequests.filter((r) => r.ok).length, 1);
    assert.match(String(fixture.calls('tools/call')[0]!.headers.authorization), /^Bearer at-/);
  } finally { await done(); }
});

test('without a credentials service the reference is read from the process environment', async () => {
  const host = new FakeHost();
  const value = secret();
  const ref = `MCPC_TEST_${randomBytes(4).toString('hex').toUpperCase()}`;
  process.env[ref] = value;
  try {
    const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: ref } }), { clientId: 'cli', clientSecret: value });
    try {
      assert.deepEqual(host.live(), ['mcp__fx__echo']);
      assert.equal(fixture.tokenRequests.filter((r) => r.ok).length, 1);
    } finally { await done(); }
  } finally {
    delete process.env[ref];
  }
});

test('a wrong secret keeps the server unconnected and no log line holds the secret', async () => {
  const host = new FakeHost();
  const wrong = secret();
  host.services.credentials = credentials({ FX_SECRET: wrong });
  const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' } }), { clientId: 'cli', clientSecret: secret(), echoCredentialOnError: true });
  try {
    assert.deepEqual(host.live(), []);
    assert.ok(fixture.tokenRequests.length >= 1);
    const text = host.logs.map((l) => l.message).join('\n');
    assert.match(text, /mcp-client\(fx\): the authorization server rejected the client credentials \(invalid_client\)/);
    assert.equal(text.includes(wrong), false, 'secret leaked into logs');
    assert.equal(text.includes(Buffer.from(`cli:${wrong}`).toString('base64')), false);
  } finally { await done(); }
});

test('a missing credential is reported by name and nothing is sent', async () => {
  const host = new FakeHost();
  host.services.credentials = credentials({});
  const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_ABSENT' } }), { clientId: 'cli', clientSecret: secret() });
  try {
    assert.match(host.logs.map((l) => l.message).join('\n'), /credential "FX_ABSENT" is not configured/);
    assert.equal(fixture.requests.length, 0);
  } finally { await done(); }
});

test('a credential update for a referenced name reconnects with the new value', async () => {
  const host = new FakeHost();
  const first = secret();
  const second = secret();
  const values: Record<string, string> = { FX_SECRET: first };
  host.services.credentials = { resolve: async (ref: string) => (values[ref] === undefined ? undefined : { value: values[ref]!, source: 'file' }) };
  const oauth = { clientId: 'cli', clientSecret: first };
  const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' } }), oauth);
  try {
    assert.deepEqual(host.live(), ['mcp__fx__echo']);
    const discovers = fixture.calls('server/discover').length;
    oauth.clientSecret = second;
    values.FX_SECRET = second;
    host.emit('credentials/reference-updated', 'OTHER_NAME');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(fixture.calls('server/discover').length, discovers, 'an unrelated reference must not reconnect');
    host.emit('credentials/reference-updated', 'FX_SECRET');
    await waitFor(() => fixture.calls('server/discover').length > discovers && host.live().length === 1);
    await host.registered.filter((r) => !r.disposed)[0]!.def.execute({}, exec());
    assert.equal(fixture.tokenRequests.at(-1)!.ok, true);
  } finally { await done(); }
});

test('an entry without auth sends no Authorization header and resolves nothing', async () => {
  const host = new FakeHost();
  const store = credentials({});
  host.services.credentials = store;
  const { fixture, done } = await start(host, () => ({}), undefined);
  try {
    await host.registered[0]!.def.execute({}, exec());
    for (const r of fixture.requests) assert.equal(r.headers.authorization, undefined);
    assert.deepEqual(store.refs, []);
  } finally { await done(); }
});

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('invalid_client stops reconnecting, logs why without the secret, and a credential update resumes', async () => {
  const host = new FakeHost();
  const wrong = secret();
  const good = secret();
  const values: Record<string, string> = { FX_SECRET: wrong };
  host.services.credentials = { resolve: async (ref: string) => (values[ref] === undefined ? undefined : { value: values[ref]!, source: 'file' }) };
  const { fixture, done } = await start(host, (f) => ({ auth: { type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' } }), { clientId: 'cli', clientSecret: good, echoCredentialOnError: true });
  try {
    assert.deepEqual(host.live(), []);
    const attempts = fixture.tokenRequests.length;
    assert.ok(attempts >= 1);
    // Backoff would retry after 1 s and again after 2 s; nothing may be sent.
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(fixture.tokenRequests.length, attempts, 'retried with rejected credentials');
    const text = host.logs.map((l) => l.message).join('\n');
    assert.match(text, /mcp-client\(fx\): the authorization server rejected the client credentials \(invalid_client\); not retrying until credential "FX_SECRET" changes or this entry changes/);
    assert.equal(text.includes(wrong), false);
    assert.doesNotMatch(text, /retry in \d+ ms/);
    const [view] = host.get('mcpClient').list();
    assert.equal(view.state, 'auth-rejected');
    assert.equal(JSON.stringify(view).includes(wrong), false, 'the view holds the refused secret');
    values.FX_SECRET = good;
    host.emit('credentials/reference-updated', 'FX_SECRET');
    await waitFor(() => host.live().length === 1);
    assert.equal(host.get('mcpClient').list()[0].state, 'connected');
    await host.registered.filter((r) => !r.disposed)[0]!.def.execute({}, exec());
  } finally { await done(); }
});

test('invalid_client stops reconnecting, and a changed entry resumes', async () => {
  const host = new FakeHost();
  const good = secret();
  host.services.credentials = credentials({ BAD: secret(), GOOD: good });
  const fixture = new HttpFixture();
  fixture.oauth = { clientId: 'cli', clientSecret: good };
  fixture.tools = [echoTool];
  fixture.capabilities = { tools: {} };
  await fixture.start();
  let servers = { fx: { transport: 'streamable-http', url: fixture.url, auth: { type: 'client-credentials', clientId: 'cli', issuer: fixture.origin, clientSecretRef: 'BAD' } } };
  await apply(host as never, { servers: { get: () => servers }, listen: true, skills: true } as never);
  try {
    assert.deepEqual(host.live(), []);
    const attempts = fixture.tokenRequests.length;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(fixture.tokenRequests.length, attempts);
    servers = { fx: { ...servers.fx, auth: { ...servers.fx.auth, clientSecretRef: 'GOOD' } } };
    host.emit('loader/volatile-update');
    await waitFor(() => host.live().length === 1);
  } finally { await host.dispose(); await fixture.close(); }
});
