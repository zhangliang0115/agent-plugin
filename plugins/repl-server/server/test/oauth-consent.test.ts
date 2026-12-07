// hook-allow: localhost-only test fetch, no external egress
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { OAuthStore } from '../src/auth/oauth.ts';
import { handleOAuthRoutes } from '../src/auth/oauth-http.ts';

const REDIRECT = 'http://127.0.0.1:9999/callback';
const BINDINGS = [{ id: 'cb_one', label: 'claude code', agent: 'claude-code' }];

async function listen(
  bindings: ReadonlyArray<{ id: string; label: string; agent?: string | null }> = BINDINGS,
): Promise<{ server: Server; base: string; store: OAuthStore; clientId: string }> {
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
    });
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, store, clientId };
}

function authorizeParams(clientId: string): Record<string, string> {
  const challenge = createHash('sha256').update('test-verifier-0123456789abcdef0123456789abcdef').digest('base64url');
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 's1',
  };
}

async function submit(base: string, form: Record<string, string>): Promise<Response> {
  return await fetch(`${base}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    redirect: 'manual',
  });
}

test('the consent page has no "do not bind" choice and requires a binding', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const page = await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(clientId)).toString()}`);
  assert.equal(page.status, 200);
  const html = await page.text();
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
  const { server, base, clientId } = await listen([]);
  t.after(() => server.close());

  const html = await (
    await fetch(`${base}/authorize?${new URLSearchParams(authorizeParams(clientId)).toString()}`)
  ).text();
  assert.match(html, /\/admin/);
  assert.match(html, /<button class="allow" name="decision" value="allow" type="submit" disabled>/);
});

test('allowing without a binding is refused with a clear message and issues no code', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  for (const form of [
    { ...authorizeParams(clientId), decision: 'allow' },
    { ...authorizeParams(clientId), decision: 'allow', binding_id: '' },
  ]) {
    const response = await submit(base, form);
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

  const response = await submit(base, { ...authorizeParams(clientId), decision: 'allow', binding_id: 'cb_gone' });
  assert.equal(response.status, 400);
  assert.equal(response.headers.get('location'), null);
  const text = await response.text();
  assert.match(text, /cb_gone/);
  assert.match(text, /\/admin/);
});

test('allowing with a known binding issues a code whose token carries the binding', async (t) => {
  const { server, base, store, clientId } = await listen();
  t.after(() => server.close());

  const response = await submit(base, { ...authorizeParams(clientId), decision: 'allow', binding_id: 'cb_one' });
  assert.equal(response.status, 302);
  const location = new URL(response.headers.get('location') ?? '');
  assert.equal(location.searchParams.get('state'), 's1');
  const code = location.searchParams.get('code') ?? '';
  const taken = store.takeCode({
    code,
    clientId,
    redirectUri: REDIRECT,
    verifier: 'test-verifier-0123456789abcdef0123456789abcdef',
  });
  assert.equal(taken?.bindingId, 'cb_one');
});

test('denying still works without a binding', async (t) => {
  const { server, base, clientId } = await listen();
  t.after(() => server.close());

  const response = await submit(base, { ...authorizeParams(clientId), decision: 'deny' });
  assert.equal(response.status, 302);
  assert.equal(new URL(response.headers.get('location') ?? '').searchParams.get('error'), 'access_denied');
});
