/**
 * HTTP routes for the local OAuth authorization server: discovery, dynamic
 * registration, consent, and token exchange. Loopback-only; the caller has
 * already applied the Host allowlist.
 *
 * @module
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  authorizationServerMetadata,
  consentPage,
  protectedResourceMetadata,
  type OAuthStore,
} from './oauth.ts';
import { isLoopbackAddress, isSameOrigin } from './tokens.ts';

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body) ?? 'null';
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseForm(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(body)) out[key] = value;
  return out;
}

function redirect(res: ServerResponse, location: string): void {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function withQuery(base: string, params: Record<string, string>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

export interface OAuthHttpOptions {
  store: OAuthStore;
  /** Origin the client used, e.g. `http://127.0.0.1:8787`. */
  baseUrl: string;
  /** Bindings offered on the consent page; one must be chosen and the token inherits it. */
  listBindings?: () => Promise<ReadonlyArray<{ id: string; label: string; agent?: string | null }>>;
  /** Validates a binding id from the form; missing or unknown ids are rejected. */
  hasBinding?: (id: string) => Promise<boolean> | boolean;
  /**
   * TCP peer of the request; defaults to `req.socket.remoteAddress`. Tests override it to
   * stand in for a remote caller. The `Host` header is never used for this decision.
   */
  peerAddress?: (req: IncomingMessage) => string | undefined;
}

/** Endpoints that issue or exchange credentials; only a loopback TCP peer may use them. */
const LOOPBACK_ONLY_PATHS = new Set(['/register', '/authorize', '/token']);

/**
 * Redirect URIs a client may register: `https`, or `http` on a loopback host
 * (RFC 8252 §7.3 native-app redirects). Anything else could receive a code
 * minted on this machine.
 */
export function isAllowedRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
}

/**
 * Returns true when the request was an OAuth route and the response is written.
 * Unknown `/.well-known/*` paths fall through to the caller's 404.
 */
export async function handleOAuthRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  options: OAuthHttpOptions,
): Promise<boolean> {
  const { store, baseUrl } = options;

  if (LOOPBACK_ONLY_PATHS.has(url.pathname)) {
    const peer = options.peerAddress === undefined ? req.socket.remoteAddress : options.peerAddress(req);
    if (!isLoopbackAddress(peer)) {
      // Nothing about the client or the bindings is revealed to a remote peer.
      if (url.pathname === '/authorize') {
        sendHtml(res, 403, '<p>授权端点只接受本机（回环地址）连接。</p>');
      } else {
        sendJson(res, 403, {
          error: 'access_denied',
          error_description: 'OAuth endpoints accept loopback peers only',
        });
      }
      return true;
    }
  }

  if (url.pathname === '/.well-known/oauth-protected-resource') {
    sendJson(res, 200, protectedResourceMetadata(baseUrl));
    return true;
  }

  if (url.pathname === '/.well-known/oauth-authorization-server') {
    sendJson(res, 200, authorizationServerMetadata(baseUrl));
    return true;
  }

  if (url.pathname === '/register' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(await readBody(req)) as Record<string, unknown>;
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata' });
      return true;
    }
    const redirectUris = Array.isArray(body.redirect_uris)
      ? body.redirect_uris.filter((uri): uri is string => typeof uri === 'string' && uri !== '')
      : [];
    if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
      sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be https, or http on 127.0.0.1, localhost or [::1]',
      });
      return true;
    }
    const client = store.register({
      clientName: typeof body.client_name === 'string' ? body.client_name : undefined,
      redirectUris,
    });
    sendJson(res, 201, {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    return true;
  }

  if (url.pathname === '/authorize' && req.method === 'GET') {
    const params = Object.fromEntries(url.searchParams);
    const verdict = validateAuthorize(params, store, baseUrl);
    if (verdict.error !== undefined) {
      sendHtml(res, 400, `<p>${escapeHtml(verdict.error)}</p>`);
      return true;
    }
    const bindings = options.listBindings === undefined ? [] : await options.listBindings();
    const clientId = params['client_id'] ?? '';
    sendHtml(
      res,
      200,
      consentPage({
        clientName: verdict.clientName,
        clientId,
        redirectUri: params['redirect_uri'] ?? '',
        resource: params['resource'] ?? `${baseUrl}/mcp`,
        params,
        bindings,
        csrfToken: store.issueConsentToken(clientId),
      }),
    );
    return true;
  }

  if (url.pathname === '/authorize' && req.method === 'POST') {
    const params = parseForm(await readBody(req));
    const verdict = validateAuthorize(params, store, baseUrl);
    if (verdict.error !== undefined) {
      sendHtml(res, 400, `<p>${escapeHtml(verdict.error)}</p>`);
      return true;
    }
    // The submit must come from the page this server rendered: same origin as the
    // request Host, carrying the consent token issued with that page for this client.
    if (!isSameOrigin(header(req, 'origin'), header(req, 'host'))) {
      sendHtml(res, 403, '<p>请求来源（Origin）与本服务地址不一致，已拒绝。请在本机浏览器里重新打开授权页。</p>');
      return true;
    }
    const csrfToken = params['csrf_token'] ?? '';
    const clientId = params['client_id'] ?? '';
    if (!store.checkConsentToken(csrfToken, clientId)) {
      sendHtml(res, 403, '<p>CSRF 令牌缺失、无效或已过期，已拒绝。请从 MCP 客户端重新发起授权，在新打开的授权页上操作。</p>');
      return true;
    }
    const redirectUri = params['redirect_uri'] ?? '';
    const state = params['state'];
    if (params['decision'] !== 'allow') {
      store.consumeConsentToken(csrfToken);
      redirect(res, withQuery(redirectUri, { error: 'access_denied', ...(state === undefined ? {} : { state }) }));
      return true;
    }
    // A token is always issued for a binding: no code without a known one.
    const requestedBinding = params['binding_id'] ?? '';
    if (requestedBinding === '') {
      sendHtml(res, 400, bindingErrorPage('必须选择一个客户端绑定才能完成授权。'));
      return true;
    }
    const valid = options.hasBinding === undefined ? false : await options.hasBinding(requestedBinding);
    if (!valid) {
      sendHtml(res, 400, bindingErrorPage(`客户端绑定不存在：${requestedBinding}。`));
      return true;
    }
    const code = store.issueCode({
      clientId: params['client_id'] ?? '',
      redirectUri,
      codeChallenge: params['code_challenge'] ?? '',
      resource: params['resource'] ?? `${baseUrl}/mcp`,
      bindingId: requestedBinding,
    });
    store.consumeConsentToken(csrfToken);
    redirect(res, withQuery(redirectUri, { code, ...(state === undefined ? {} : { state }) }));
    return true;
  }

  if (url.pathname === '/token' && req.method === 'POST') {
    const form = parseForm(await readBody(req));
    const grant = form['grant_type'];
    if (grant === 'authorization_code') {
      const taken = store.takeCode({
        code: form['code'] ?? '',
        clientId: form['client_id'] ?? '',
        redirectUri: form['redirect_uri'] ?? '',
        verifier: form['code_verifier'] ?? '',
      });
      if (taken === undefined) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return true;
      }
      const tokens = store.issueTokens(taken.clientId, taken.bindingId);
      sendJson(res, 200, {
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
      return true;
    }
    if (grant === 'refresh_token') {
      const tokens = store.refreshTokens(form['refresh_token'] ?? '');
      if (tokens === undefined) {
        sendJson(res, 400, { error: 'invalid_grant' });
        return true;
      }
      sendJson(res, 200, {
        access_token: tokens.accessToken,
        token_type: 'Bearer',
        expires_in: tokens.expiresIn,
        refresh_token: tokens.refreshToken,
      });
      return true;
    }
    sendJson(res, 400, { error: 'unsupported_grant_type' });
    return true;
  }

  return false;
}

function validateAuthorize(
  params: Record<string, string>,
  store: OAuthStore,
  baseUrl: string,
): { error?: string; clientName: string } {
  if (params['response_type'] !== 'code') return { error: 'unsupported response_type', clientName: '' };
  const client = store.client(params['client_id'] ?? '');
  if (client === undefined) return { error: 'unknown client_id', clientName: '' };
  const redirectUri = params['redirect_uri'] ?? '';
  if (!client.redirectUris.includes(redirectUri)) {
    return { error: 'redirect_uri is not registered for this client', clientName: client.clientName };
  }
  if (params['code_challenge_method'] !== 'S256' || (params['code_challenge'] ?? '') === '') {
    return { error: 'PKCE S256 is required', clientName: client.clientName };
  }
  const resource = params['resource'];
  if (resource !== undefined && resource !== `${baseUrl}/mcp`) {
    return { error: `resource must be ${baseUrl}/mcp`, clientName: client.clientName };
  }
  return { clientName: client.clientName };
}

/** 400 body for a consent submit without a usable binding: what is wrong and how to fix it. */
function bindingErrorPage(problem: string): string {
  return (
    `<p>${escapeHtml(problem)}</p>` +
    '<p>请返回授权页，在「绑定客户端配置」里选择一个绑定后再点「允许访问」。' +
    '还没有绑定时，先在管理端（/admin）的客户端页新建一个，再重新发起授权。</p>'
  );
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
