// hook-allow: localhost-only test fetch, no external egress
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import test from 'node:test';

import { OAuthStore } from '../src/auth/oauth.ts';
import { handleOAuthRoutes } from '../src/auth/oauth-http.ts';

const REDIRECT = 'http://127.0.0.1:9999/callback';
const VERIFIER = 'test-verifier-0123456789abcdef0123456789abcdef';
const BINDINGS = [{ id: 'cb_one', label: 'claude code', agent: 'claude-code' }];

interface Listening {
  server: Server;
  base: string;
  store: OAuthStore;
  clientId: string;
}

/**
 * OAuth routes on 127.0.0.1. `peer` overrides the TCP peer address the routes see,
 * which is how a non-loopback caller that forges `Host: 127.0.0.1` is simulated.
 */
async function listen(
  options: {
    bindings?: ReadonlyArray<{ id: string; label: string; agent?: string | null }>;
    peer?: string;
    host?: string;
  } = {},
): Promise<Listening> {
  const bindings = options.bindings ?? BINDINGS;
  const store = new OAuthStore();
  const clientId = store.register({ clientName: 'test-client', redirectUris: [REDIRECT] }).clientId;
  let base = '';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', base);
    const handled = await handleOAuthRoutes(req, res, url, {
      store,
      baseUrl: base,
      listBindings: async () => bindings,
      hasBinding: (id) => bindings.some((binding) => binding.id === id),
      ...(options.peer === undefined ? {} : { peerAddress: () => options.peer }),
    });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, store, clientId };
}

function authorizeParams(clientId: string): Record<string, string> {
  const challenge = createHash('sha256').update(VERIFIER).digest('base64url');
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 's1',
  };
}

async function consentPage(base: string, clientId: string): Promise<string> {
  const page = await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(clientId)).toString()}`);
  assert.equal(page.status, 200);
  return await page.text();
}

function csrfOf(html: string): string {
  const match = /<input type="hidden" name="csrf_token" value="([0-9a-f]+)">/.exec(html);
  assert.ok(match !== null, 'the consent page carries a CSRF token');
  return match[1] ?? '';
}

async function post(base: string, form: Record<string, string>, headers: Record<string, string>): Promise<Response> {
  return await fetch(`${base}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
  });
}

/** Browser-like submit: CSRF token from a freshly served page, same-origin `Origin`. */
async function submit(base: string, clientId: string, extra: Record<string, string>): Promise<Response> {
  const csrf = csrfOf(await consentPage(base, clientId));
  return await post(base, { ...authorizeParams(clientId), csrf_token: csrf, ...extra }, { origin: base });
}

// --- consent page ------------------------------------------------------------

test('the consent page has no "do not bind" choice and requires a binding', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const html = await consentPage(base, clientId);
  assert.ok(!html.includes('不绑定'), 'the "do not bind" option is gone');
  assert.match(html, /<select id="binding_id" name="binding_id" required>/);
  assert.match(html, /<option value="cb_one">claude code · claude-code<\/option>/);
  // The only empty-valued option is a disabled placeholder, so it cannot be submitted.
  assert.match(html, /<option value="" disabled selected>/);
  assert.ok(!/<option value="">/.test(html));
  // The required select must not block the deny button in the browser.
  assert.match(html, /<button class="deny" name="decision" value="deny" type="submit" formnovalidate>/);
  assert.match(html, /<button class="allow" name="decision" value="allow" type="submit">/);
});

test('with no bindings the consent page says how to create one and cannot allow', async (t) => {
  const { server, base, clientId } = await listen({ bindings: [] });
  t.after(() => server.close());

  const html = await consentPage(base, clientId);
  assert.match(html, /\/admin/);
  assert.match(html, /<button class="allow" name="decision" value="allow" type="submit" disabled>/);
});

test('a csrf_token in the authorize query cannot replace the one the page issues', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const query = new URLSearchParams({ ...authorizeParams(clientId), csrf_token: 'f00d' }).toString();
  const html = await (await fetch(`${base}/authorize?${query}`)).text();
  assert.ok(!html.includes('value="f00d"'), 'query-supplied csrf_token is not echoed');
  assert.equal(html.match(/name="csrf_token"/g)?.length, 1);
});

// --- normal authorization (Claude Code's local flow) -------------------------

test('a loopback browser with the page token and same Origin gets a bound code', async (t) => {
  const { server, base, store, clientId } = await listen();
  t.after(() => server.close());

  const response = await submit(base, clientId, { decision: 'allow', binding_id: 'cb_one' });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location') ?? '');
  assert.equal(location.searchParams.get('state'), 's1');
  const taken = store.takeCode({
    code: location.searchParams.get('code') ?? '',
    clientId,
    redirectUri: REDIRECT,
    verifier: VERIFIER,
  });
  assert.equal(taken?.bindingId, 'cb_one');
});

test('the consent token is single-use once a code has been issued', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const csrf = csrfOf(await consentPage(base, clientId));
  const form = { ...authorizeParams(clientId), csrf_token: csrf, decision: 'allow', binding_id: 'cb_one' };
  assert.equal((await post(base, form, { origin: base })).status, 302);
  assert.equal((await post(base, form, { origin: base })).status, 403);
});

test('a consent token issued for one client is refused for another', async (t) => {
  const { server, base, store, clientId } = await listen();
  t.after(() => server.close());

  const other = store.register({ clientName: 'other', redirectUris: [REDIRECT] }).clientId;
  const csrf = csrfOf(await consentPage(base, clientId));
  const response = await post(
    base,
    { ...authorizeParams(other), csrf_token: csrf, decision: 'allow', binding_id: 'cb_one' },
    { origin: base },
  );
  assert.equal(response.status, 403);
});

test('denying still works without a binding', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const response = await submit(base, clientId, { decision: 'deny' });
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get('location') ?? '').searchParams.get('error'), 'access_denied');
});

// --- binding is mandatory ----------------------------------------------------

test('allowing without a binding is refused with a clear message and issues no code', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const extras: Array<Record<string, string>> = [{ decision: 'allow' }, { decision: 'allow', binding_id: '' }];
  for (const extra of extras) {
    const response = await submit(base, clientId, extra);
    assert.equal(response.status, 400);
    assert.equal(response.headers.get('location'), null);
    const text = await response.text();
    assert.match(text, /必须选择一个客户端绑定/);
    assert.match(text, /\/admin/);
  }
});

test('allowing with an unknown binding is refused with a clear message', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const response = await submit(base, clientId, { decision: 'allow', binding_id: 'cb_gone' });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('location'), null);
  const text = await response.text();
  assert.match(text, /cb_gone/);
  assert.match(text, /\/admin/);
});

// --- review probe B: forged Host, CSRF, Origin, redirect URI -----------------

test('a non-loopback peer that forges Host: 127.0.0.1 is refused on every OAuth endpoint', async (t) => {
  const { server, base, clientId } = await listen({ peer: '203.0.113.7' });
  t.after(() => server.close());
  const forged = { host: '127.0.0.1:8787' };

  const register = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...forged },
    body: JSON.stringify({ client_name: 'x', redirect_uris: [REDIRECT] }),
  });
  assert.equal(register.status, 403);

  const page = await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(clientId)).toString()}`, {
    headers: forged,
  });
  assert.equal(page.status, 403);
  const pageText = await page.text();
  assert.ok(!pageText.includes('cb_one'), 'no binding id leaks to a non-loopback peer');
  assert.ok(!pageText.includes('claude code'), 'no binding label leaks to a non-loopback peer');

  const submitted = await post(
    base,
    { ...authorizeParams(clientId), decision: 'allow', binding_id: 'cb_one' },
    { ...forged, origin: 'http://127.0.0.1:8787' },
  );
  assert.equal(submitted.status, 403);
  assert.equal(submitted.headers.get('location'), null);

  const token = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...forged },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'x' }).toString(),
  });
  assert.equal(token.status, 403);
});

test('a real non-loopback TCP peer is refused even with Host: 127.0.0.1', async (t) => {
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;
  if (lan === undefined) {
    t.skip('no non-loopback IPv4 interface on this machine');
    return;
  }
  const { server, clientId } = await listen({ host: '0.0.0.0' });
  t.after(() => server.close());
  const port = (server.address() as AddressInfo).port;

  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        host: lan,
        port,
        localAddress: lan,
        path: `/authorize?${new URLSearchParams(authorizeParams(clientId)).toString()}`,
        headers: { host: `127.0.0.1:${port}` },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(status, 403);
});

test('a consent POST without a CSRF token, or with a wrong one, is refused', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const form = { ...authorizeParams(clientId), decision: 'allow', binding_id: 'cb_one' };
  const missing = await post(base, form, { origin: base });
  assert.equal(missing.status, 403);
  assert.equal(missing.headers.get('location'), null);
  assert.match(await missing.text(), /CSRF/);

  await consentPage(base, clientId);
  const wrong = await post(base, { ...form, csrf_token: 'ab'.repeat(32) }, { origin: base });
  assert.equal(wrong.status, 403);
});

test('a consent POST from another Origin, or with no Origin, is refused', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const csrf = csrfOf(await consentPage(base, clientId));
  const form = { ...authorizeParams(clientId), csrf_token: csrf, decision: 'allow', binding_id: 'cb_one' };

  const cross = await post(base, form, { origin: 'http://evil.example' });
  assert.equal(cross.status, 403);
  assert.equal(cross.headers.get('location'), null);
  assert.match(await cross.text(), /Origin/);

  const none = await post(base, form, {});
  assert.equal(none.status, 403);

  // The token survives refused attempts, so the real page can still submit.
  assert.equal((await post(base, form, { origin: base })).status, 302);
});

test('/register accepts only loopback http or https redirect URIs', async (t) => {
  const { server, base } = await listen();
  t.after(() => server.close());

  const register = async (uri: string): Promise<number> =>
    (
      await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'x', redirect_uris: [uri] }),
      })
    ).status;

  for (const good of [
    'http://127.0.0.1:53682/callback',
    'http://localhost:33418/callback',
    'http://localhost/callback',
    'http://[::1]:8080/cb',
    'https://client.example/cb',
  ]) {
    assert.equal(await register(good), 201, good);
  }
  for (const bad of [
    'http://attacker.example/cb',
    'http://127.0.0.1.attacker.example/cb',
    'http://10.0.0.5/cb',
    'javascript:alert(1)',
    'custom-app://callback',
    'not a url',
  ]) {
    assert.equal(await register(bad), 400, bad);
  }

  // One bad URI rejects the whole registration.
  const mixed = await fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:1/cb', 'http://attacker.example/cb'] }),
  });
  assert.equal(mixed.status, 400);
  assert.equal(((await mixed.json()) as { error: string }).error, 'invalid_redirect_uri');
});
