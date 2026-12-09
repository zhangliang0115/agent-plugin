import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';

import { HttpFixture, RpcError } from './fixture/http-fixture.ts';
import type { FixtureOAuth } from './fixture/http-fixture.ts';
import { McpConnection } from '../src/index.ts';
import type { AuthInput } from '../src/index.ts';
import { normalizeEntry } from '../src/server-entry.ts';

/** Secrets are generated per run so no fixed value lands in a file or snapshot. */
function secret(): string {
  return `s3cr3t-${randomBytes(12).toString('hex')}`;
}

interface Harness {
  fixture: HttpFixture;
  connection: McpConnection;
  logs: string[];
  resolved: string[];
}

async function withOAuth(
  oauth: FixtureOAuth | undefined,
  auth: (f: HttpFixture) => AuthInput | undefined,
  secrets: Record<string, string>,
  body: (h: Harness) => Promise<void>,
  setup: (f: HttpFixture) => void = () => undefined,
): Promise<void> {
  const fixture = new HttpFixture();
  fixture.oauth = oauth;
  fixture.tools = [{ name: 'echo', inputSchema: { type: 'object' } }];
  fixture.handlers.set('tools/call', (p) => ({ content: [{ type: 'text', text: `echo:${JSON.stringify(p.arguments)}` }] }));
  setup(fixture);
  await fixture.start();
  const logs: string[] = [];
  const resolved: string[] = [];
  const authInput = auth(fixture);
  const connection = new McpConnection({
    name: 'fx',
    entry: normalizeEntry('fx', { transport: 'streamable-http', url: fixture.url, toolCallTimeoutMs: 5000, ...(authInput === undefined ? {} : { auth: authInput }) }),
    clientInfo: { name: 'mcp-client-test', version: '0.0.0' },
    logger: {
      debug: (m) => logs.push(m), info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m),
    },
    resolveSecret: async (ref) => {
      resolved.push(ref);
      return secrets[ref];
    },
  });
  try {
    await body({ fixture, connection, logs, resolved });
  } finally {
    await connection.close();
    await fixture.close();
  }
}

function callOnce(c: McpConnection): Promise<unknown> {
  return c.callTool('echo', { text: 'hi' }, { signal: new AbortController().signal });
}

test('client credentials: fetches a token from /token and calls a tool with it', async () => {
  const clientSecret = secret();
  await withOAuth(
    { clientId: 'cli', clientSecret },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: clientSecret },
    async ({ fixture, connection, resolved }) => {
      await connection.connect();
      const result = await callOnce(connection);
      assert.deepEqual(result, { content: [{ type: 'text', text: 'echo:{"text":"hi"}' }] });
      assert.deepEqual(resolved, ['FX_SECRET']);
      assert.equal(fixture.tokenRequests.length, 1);
      assert.equal(fixture.tokenRequests[0]!.ok, true);
      assert.equal(fixture.tokenRequests[0]!.body.get('grant_type'), 'client_credentials');
      assert.equal(fixture.tokenRequests[0]!.body.get('resource'), fixture.url);
      const [token] = [...fixture.issuedTokens];
      const call = fixture.calls('tools/call')[0]!;
      assert.equal(call.headers.authorization, `Bearer ${token}`);
    },
  );
});

test('an expired token is replaced: 401, a new client_credentials grant, and the call succeeds', async () => {
  const clientSecret = secret();
  await withOAuth(
    { clientId: 'cli', clientSecret, expiresIn: 1 },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: clientSecret },
    async ({ fixture, connection }) => {
      await connection.connect();
      await callOnce(connection);
      const first = [...fixture.issuedTokens][0];
      fixture.expireTokens();
      const before = fixture.unauthorized;
      const result = await callOnce(connection);
      assert.deepEqual(result, { content: [{ type: 'text', text: 'echo:{"text":"hi"}' }] });
      assert.equal(fixture.unauthorized, before + 1);
      assert.equal(fixture.tokenRequests.filter((r) => r.ok).length, 2);
      const second = [...fixture.issuedTokens][0];
      assert.notEqual(second, first);
      assert.equal(fixture.calls('tools/call').at(-1)!.headers.authorization, `Bearer ${second}`);
    },
  );
});

test('a wrong secret fails to connect without the secret in the error or the logs', async () => {
  const good = secret();
  const wrong = secret();
  await withOAuth(
    { clientId: 'cli', clientSecret: good, echoCredentialOnError: true },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: wrong },
    async ({ fixture, connection, logs }) => {
      const error = await connection.connect().then(() => undefined, (e: unknown) => e as Error);
      assert.ok(error instanceof Error, 'connect must fail');
      assert.equal(fixture.tokenRequests.length >= 1, true);
      assert.equal(fixture.tokenRequests[0]!.ok, false);
      const seen = [error.message, String(error.stack), JSON.stringify(error, Object.getOwnPropertyNames(error)), ...logs].join('\n');
      assert.equal(seen.includes(wrong), false, 'secret leaked');
      assert.equal(seen.includes(Buffer.from(`cli:${wrong}`).toString('base64')), false, 'basic credential leaked');
      assert.match(error.message, /invalid_client|client authentication failed/);
      assert.match(error.message, /\[redacted\]/);
    },
  );
});

test('a token echoed back by the server is redacted from the tool error', async () => {
  const clientSecret = secret();
  await withOAuth(
    { clientId: 'cli', clientSecret },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: clientSecret },
    async ({ fixture, connection, logs }) => {
      fixture.handlers.set('tools/call', (_p, request) => { throw new RpcError(-32000, `rejected header ${request.headers.authorization}`); });
      await connection.connect();
      const error = await callOnce(connection).then(() => undefined, (e: unknown) => e as Error);
      assert.ok(error instanceof Error);
      const token = [...fixture.issuedTokens][0]!;
      assert.equal(`${error.message}\n${String(error.stack)}\n${logs.join('\n')}`.includes(token), false, 'token leaked');
      assert.match(error.message, /rejected header Bearer \[redacted\]/);
    },
  );
});

test('a missing credential fails before any network request and names only the reference', async () => {
  await withOAuth(
    { clientId: 'cli', clientSecret: secret() },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_MISSING' }),
    {},
    async ({ fixture, connection }) => {
      await assert.rejects(connection.connect(), /credential "FX_MISSING".*not configured/);
      assert.equal(fixture.requests.length, 0);
      assert.equal(fixture.tokenRequests.length, 0);
    },
  );
});

test('private_key_jwt: signs an ES256 assertion with the referenced key', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  await withOAuth(
    { clientId: 'svc', publicKey },
    (f) => ({ type: 'private-key-jwt', clientId: 'svc', issuer: f.origin, privateKeyRef: 'FX_KEY', algorithm: 'ES256' }),
    // A PEM stored in an env file as one line with literal "\n" escapes.
    { FX_KEY: pem.trimEnd().replaceAll('\n', '\\n') },
    async ({ fixture, connection, logs }) => {
      await connection.connect();
      await callOnce(connection);
      const request = fixture.tokenRequests[0]!;
      assert.equal(request.ok, true);
      assert.equal(request.headers.authorization, undefined);
      const assertion = request.body.get('client_assertion')!;
      assert.equal(logs.join('\n').includes(assertion), false);
    },
  );
});

test('static assertion: sends the referenced pre-built JWT', async () => {
  const assertion = `eyJhbGciOiJub25lIn0.${randomBytes(12).toString('base64url')}.sig`;
  await withOAuth(
    { clientId: 'svc', assertion },
    (f) => ({ type: 'static-jwt', clientId: 'svc', issuer: f.origin, assertionRef: 'FX_ASSERTION' }),
    { FX_ASSERTION: assertion },
    async ({ fixture, connection }) => {
      await connection.connect();
      await callOnce(connection);
      assert.equal(fixture.tokenRequests[0]!.ok, true);
      assert.equal(fixture.tokenRequests[0]!.body.get('client_assertion'), assertion);
    },
  );
});

test('a credential for another issuer is not sent to the advertised authorization server', async () => {
  const clientSecret = secret();
  await withOAuth(
    { clientId: 'cli', clientSecret },
    () => ({ type: 'client-credentials', clientId: 'cli', issuer: 'https://auth.example.com', clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: clientSecret },
    async ({ fixture, connection }) => {
      await assert.rejects(connection.connect());
      assert.equal(fixture.tokenRequests.length, 0);
    },
  );
});

test('without auth no Authorization header is sent and no secret is resolved', async () => {
  await withOAuth(
    undefined,
    () => undefined,
    {},
    async ({ fixture, connection, resolved }) => {
      await connection.connect();
      await callOnce(connection);
      assert.ok(fixture.requests.length >= 2);
      for (const r of fixture.requests) assert.equal(r.headers.authorization, undefined, `${r.method} carried Authorization`);
      assert.deepEqual(resolved, []);
    },
  );
});

test('credentialRejection recognises the refused-credentials OAuth codes only', async () => {
  const { credentialRejection } = await import('../src/index.ts');
  assert.equal(credentialRejection(Object.assign(new Error('x'), { code: 'invalid_client' })), 'invalid_client');
  assert.equal(credentialRejection(new Error('wrapped', { cause: Object.assign(new Error('y'), { code: 'unauthorized_client' }) })), 'unauthorized_client');
  assert.equal(credentialRejection(Object.assign(new Error('x'), { code: 'server_error' })), undefined);
  assert.equal(credentialRejection(Object.assign(new Error('x'), { code: -32000 })), undefined);
  assert.equal(credentialRejection('invalid_client'), undefined);
});

test('a wrong secret surfaces as invalid_client', async () => {
  const { credentialRejection } = await import('../src/index.ts');
  await withOAuth(
    { clientId: 'cli', clientSecret: secret() },
    (f) => ({ type: 'client-credentials', clientId: 'cli', issuer: f.origin, clientSecretRef: 'FX_SECRET' }),
    { FX_SECRET: secret() },
    async ({ connection }) => {
      const error = await connection.connect().then(() => undefined, (e: unknown) => e);
      assert.equal(credentialRejection(error), 'invalid_client');
    },
  );
});
