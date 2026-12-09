/**
 * Minimal Streamable HTTP MCP server for contract tests. It speaks the
 * 2026-07-28 wire directly (per-request `_meta`, `server/discover`,
 * `resultType`), so tests control every field the client reads: cache hints,
 * task handles, `input_required` rounds and `subscriptions/listen` streams.
 * Every request is recorded with its HTTP headers. @module
 */
import http from 'node:http';
import { randomBytes, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/**
 * OAuth protection for the fixture: the MCP endpoint answers 401 without a
 * token it issued, and the same origin serves protected resource metadata
 * (RFC 9728), authorization server metadata (RFC 8414) and a
 * `client_credentials` token endpoint.
 */
export interface FixtureOAuth {
  clientId: string;
  /** Accepted `client_secret_basic` secret. */
  clientSecret?: string;
  /** Public key that verifies a `private_key_jwt` assertion (ES256 or RS256). */
  publicKey?: KeyObject;
  /** Accepted pre-built assertion, compared verbatim. */
  assertion?: string;
  /** `expires_in` of issued tokens, in seconds. */
  expiresIn?: number;
  /** Hostile authorization server: put the submitted credential into `error_description`. */
  echoCredentialOnError?: boolean;
}

/** One request to the fixture's `/token` endpoint. */
export interface TokenRequest {
  readonly headers: http.IncomingHttpHeaders;
  readonly body: URLSearchParams;
  readonly ok: boolean;
}

/** One JSON-RPC request the client sent, with its HTTP headers. */
export interface Recorded {
  readonly method: string;
  readonly id: unknown;
  readonly headers: http.IncomingHttpHeaders;
  readonly params: Record<string, any>;
}

/** Thrown by a handler to answer with a JSON-RPC error. */
export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** Answers one request; the returned object becomes `result` (default `resultType: complete`). */
export type Handler = (params: Record<string, any>, request: Recorded) => unknown;

interface ListenStream {
  readonly res: http.ServerResponse;
  readonly filter: Record<string, unknown>;
}

export class HttpFixture {
  readonly requests: Recorded[] = [];
  readonly handlers = new Map<string, Handler>();
  capabilities: Record<string, unknown> = { tools: { listChanged: true } };
  instructions: string | undefined;
  tools: Record<string, unknown>[] = [];
  toolsTtlMs = 0;
  toolsScope: 'public' | 'private' = 'private';
  url = '';
  /** Set before `start()` to protect the MCP endpoint with OAuth. */
  oauth: FixtureOAuth | undefined;
  readonly tokenRequests: TokenRequest[] = [];
  /** Tokens the token endpoint issued and has not revoked. */
  readonly issuedTokens = new Set<string>();
  /** Number of MCP POSTs answered with 401. */
  unauthorized = 0;
  private readonly streams = new Map<unknown, ListenStream>();
  private readonly server = http.createServer((req, res) => {
    void this.onRequest(req, res);
  });

  constructor() {
    this.handlers.set('server/discover', () => ({
      supportedVersions: ['2026-07-28'],
      capabilities: this.capabilities,
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'fixture', version: '1.0.0' } },
      ...(this.instructions === undefined ? {} : { instructions: this.instructions }),
      ttlMs: 0,
      cacheScope: 'private',
    }));
    this.handlers.set('tools/list', () => ({ tools: this.tools, ttlMs: this.toolsTtlMs, cacheScope: this.toolsScope }));
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}/mcp`;
    return this;
  }

  async close(): Promise<void> {
    this.dropStreams();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Requests of one method, in arrival order. */
  calls(method: string): Recorded[] {
    return this.requests.filter((r) => r.method === method);
  }

  /** Origin of the fixture; the issuer of its authorization server. */
  get origin(): string {
    return new URL(this.url).origin;
  }

  /** Forget every issued token, as if they had expired. */
  expireTokens(): void {
    this.issuedTokens.clear();
  }

  /** Number of open `subscriptions/listen` streams. */
  get openStreams(): number {
    return this.streams.size;
  }

  /** Push a notification on every open listen stream whose filter asked for it. */
  notify(method: string, filterKey: string, params: Record<string, unknown> = {}): number {
    let sent = 0;
    for (const [id, stream] of this.streams) {
      if (stream.filter[filterKey] !== true) continue;
      writeEvent(stream.res, {
        jsonrpc: '2.0',
        method,
        params: { ...params, _meta: { 'io.modelcontextprotocol/subscriptionId': id } },
      });
      sent += 1;
    }
    return sent;
  }

  /** Drop every listen stream without a response: an unexpected disconnect. */
  dropStreams(): void {
    for (const stream of this.streams.values()) stream.res.destroy();
    this.streams.clear();
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://fixture').pathname;
    if (this.oauth !== undefined && req.method === 'GET' && this.onOAuthMetadata(path, res)) return;
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (this.oauth !== undefined && path === '/token') {
      this.onToken(req, Buffer.concat(chunks).toString('utf8'), res);
      return;
    }
    if (this.oauth !== undefined) {
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      if (bearer === undefined || !this.issuedTokens.has(bearer)) {
        this.unauthorized += 1;
        res.writeHead(401, {
          'www-authenticate': `Bearer resource_metadata="${this.origin}/.well-known/oauth-protected-resource/mcp"`,
          'content-type': 'application/json',
        }).end(JSON.stringify({ error: 'invalid_token' }));
        return;
      }
    }
    const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>;
    if (typeof message.method !== 'string') {
      res.writeHead(202).end();
      return;
    }
    const recorded: Recorded = { method: message.method, id: message.id, headers: req.headers, params: message.params ?? {} };
    this.requests.push(recorded);
    if (message.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    if (message.method === 'subscriptions/listen') {
      const filter = (recorded.params.notifications ?? {}) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      writeEvent(res, {
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { _meta: { 'io.modelcontextprotocol/subscriptionId': message.id }, notifications: filter },
      });
      this.streams.set(message.id, { res, filter });
      res.on('close', () => this.streams.delete(message.id));
      return;
    }
    const handler = this.handlers.get(message.method);
    let body: Record<string, unknown>;
    if (handler === undefined) {
      body = { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    } else {
      try {
        const result = (await handler(recorded.params, recorded)) as Record<string, unknown> | undefined;
        body = { jsonrpc: '2.0', id: message.id, result: { resultType: 'complete', ...(result ?? {}) } };
      } catch (error) {
        const e = error instanceof RpcError ? error : new RpcError(-32603, String(error));
        body = { jsonrpc: '2.0', id: message.id, error: { code: e.code, message: e.message, ...(e.data === undefined ? {} : { data: e.data }) } };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }

  private onOAuthMetadata(path: string, res: http.ServerResponse): boolean {
    const json = (value: unknown): void => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    if (path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource') {
      json({ resource: this.url, authorization_servers: [this.origin] });
      return true;
    }
    if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration') {
      json({
        issuer: this.origin,
        authorization_endpoint: `${this.origin}/authorize`,
        token_endpoint: `${this.origin}/token`,
        response_types_supported: ['code'],
        grant_types_supported: ['client_credentials'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'private_key_jwt'],
        token_endpoint_auth_signing_alg_values_supported: ['ES256', 'RS256'],
      });
      return true;
    }
    return false;
  }

  private onToken(req: http.IncomingMessage, raw: string, res: http.ServerResponse): void {
    const oauth = this.oauth as FixtureOAuth;
    const body = new URLSearchParams(raw);
    let submitted = '';
    let ok = false;
    const basic = /^Basic (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (basic !== undefined) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      const id = decodeURIComponent(decoded.slice(0, colon));
      submitted = decodeURIComponent(decoded.slice(colon + 1));
      ok = oauth.clientSecret !== undefined && id === oauth.clientId && submitted === oauth.clientSecret;
    } else if (body.get('client_assertion_type') === 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') {
      submitted = body.get('client_assertion') ?? '';
      ok = (oauth.assertion !== undefined && submitted === oauth.assertion)
        || (oauth.publicKey !== undefined && verifyAssertion(submitted, oauth.publicKey, oauth.clientId, this.origin));
    }
    ok = ok && body.get('grant_type') === 'client_credentials';
    this.tokenRequests.push({ headers: req.headers, body, ok });
    if (!ok) {
      const description = oauth.echoCredentialOnError === true ? `client authentication failed for ${submitted}` : 'client authentication failed';
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid_client', error_description: description }));
      return;
    }
    const token = `at-${randomBytes(16).toString('hex')}`;
    this.issuedTokens.add(token);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: oauth.expiresIn ?? 3600 }));
  }
}

/** Verify an ES256 or RS256 client assertion: signature, `iss`/`sub` = client id, `aud` = issuer, not expired. */
function verifyAssertion(jwt: string, key: KeyObject, clientId: string, audience: string): boolean {
  const parts = jwt.split('.');
  if (parts.length !== 3) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as { alg?: string };
    const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = Buffer.from(parts[2]!, 'base64url');
    const valid = header.alg === 'ES256'
      ? verify('sha256', data, { key, dsaEncoding: 'ieee-p1363' }, signature)
      : header.alg === 'RS256' && verify('sha256', data, key, signature);
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    return valid && claims.iss === clientId && claims.sub === clientId && aud.includes(audience)
      && typeof claims.exp === 'number' && claims.exp * 1000 > Date.now();
  } catch {
    return false;
  }
}

function writeEvent(res: http.ServerResponse, message: unknown): void {
  res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
}
