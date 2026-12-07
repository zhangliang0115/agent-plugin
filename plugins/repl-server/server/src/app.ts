import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { createLog, type LogFn } from './log.ts';
import { isAllowedHost, type HostAllowlist } from './auth/tokens.ts';
import { clientKeyFor, resolveIdentity, toRequestIdentity, type IdentityConfig } from './auth/identity.ts';
import { handleOAuthRoutes } from './auth/oauth-http.ts';
import type { OAuthStore } from './auth/oauth.ts';
import { parseClientInfo } from './client-info.ts';
import type { JsonRpcDispatcher } from './mcp/jsonrpc.ts';
import type { Catalog, ExecutionGateway, RequestIdentity } from './ports.ts';
import type { ReportService } from './reports/service.ts';
import {
  TransportSessionLimitError,
  type TransportSession,
  type TransportSessionRegistry,
} from './sessions/transport.ts';
import { KNOWN_PROTOCOL_VERSIONS } from './mcp/discover.ts';
import type { McpTaskStore } from './tasks/mcp-tasks.ts';
import type { ScriptService } from './scripts/service.ts';
import { VERSION } from '@zhangliang0115/repl-server-core';

export interface McpContext {
  identity: RequestIdentity;
  gateway: ExecutionGateway;
  catalog: Catalog;
  tasks: McpTaskStore;
  /** Effective capability: declared by this request and not vetoed by the binding's agent. */
  tasksDeclared: boolean;
  /** Legacy `Mcp-Session-Id`, or the derived client key of a modern request (same as `identity.mcp`). */
  transportId: string;
  /** JSON-RPC id of this request; `null` for notifications. Stamped into eval audits. */
  requestId: string | number | null;
  /** Present when the report pipeline is wired; `report_problem` needs it. */
  reports?: ReportService;
  /** Present when the script library is wired; save_script/search_scripts need it. */
  scripts?: ScriptService;
  /** Audit sink for tool events outside an eval. */
  audit?: (event: Record<string, unknown> & { event: string }) => void;
}

export interface AppOptions {
  identity: IdentityConfig;
  /** Host allowlist for `/health` and `/mcp`; defaults to loopback-only. */
  allowedHosts?: HostAllowlist;
  sessions: TransportSessionRegistry;
  gateway: ExecutionGateway;
  catalog: Catalog;
  tasks: McpTaskStore;
  dispatcher: JsonRpcDispatcher<McpContext>;
  /** Report service for the `report_problem` tool. */
  reports?: ReportService;
  /** Script library for `save_script` / `search_scripts` and scriptId runs. */
  scripts?: ScriptService;
  /** Audit sink for top-level tool events that have no eval (e.g. `script_saved`). */
  audit?: (event: Record<string, unknown> & { event: string }) => void;
  /** Returns true when the admin layer wrote the response. */
  admin?: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>;
  /** Protocol-frame audit hooks (`summary`/`full` decided by the writer). */
  frames?: {
    recordIn(input: Record<string, unknown>): void;
    recordOut(input: Record<string, unknown>): void;
  };
  /**
   * Observes the identity resolved for a request, keyed by its scope (legacy
   * `Mcp-Session-Id` or modern client key). The admin client list uses it to
   * show live binding/client per legacy transport session.
   */
  onSessionActivity?: (transportId: string, identity: RequestIdentity) => void;
  /** Local OAuth authorization server; discovery and consent routes mount when present. */
  oauth?: {
    store: OAuthStore;
    /** Origin clients call; defaults to the request Host header. */
    baseUrl?: string;
    /** Bindings offered on the consent page. */
    listBindings?: () => Promise<ReadonlyArray<{ id: string; label: string; agent?: string | null }>>;
    /** Validates a binding id submitted with the consent form. */
    hasBinding?: (id: string) => boolean | Promise<boolean>;
  };
  health?: () => Record<string, unknown>;
  log?: LogFn;
}

const MAX_BODY_BYTES = 1 << 20;

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body) ?? 'null';
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class BodyTooLargeError extends Error {}

function headerOf(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** `Mcp-Session-Id`, with an empty value treated as absent: it can never name a session. */
function sessionHeaderOf(req: IncomingMessage): string | undefined {
  const value = headerOf(req, 'mcp-session-id');
  return value === '' ? undefined : value;
}

function methodOf(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null;
  const method = (message as { method?: unknown }).method;
  return typeof method === 'string' ? method : null;
}

function declaredTasks(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const params = (message as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return false;
  const meta = (params as Record<string, unknown>)['_meta'];
  if (typeof meta !== 'object' || meta === null) return false;
  const caps = (meta as Record<string, unknown>)['io.modelcontextprotocol/clientCapabilities'];
  if (typeof caps !== 'object' || caps === null) return false;
  const extensions = (caps as Record<string, unknown>).extensions;
  if (typeof extensions !== 'object' || extensions === null) return false;
  return (
    (extensions as Record<string, unknown>)['io.modelcontextprotocol/tasks'] !== undefined
  );
}

/** Builds the HTTP surface: `/mcp` modern + legacy, `/admin` delegated, `/health`. */
export function createApp(options: AppOptions): Server {
  const log = options.log ?? createLog((line) => console.error(line));

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    try {
      // DNS-rebinding guard for the public surfaces; the admin layer applies
      // the same check on its own path (protocol.md §1).
      if (
        (url.pathname === '/health' || url.pathname === '/mcp')
        && !isAllowedHost(req.headers.host, options.allowedHosts)
      ) {
        sendJson(res, 403, {
          error: { code: 'FORBIDDEN_HOST', message: `host not allowed: ${req.headers.host ?? '<missing>'}` },
        });
        return;
      }

      const oauthPath =
        url.pathname.startsWith('/.well-known/')
        || url.pathname === '/register'
        || url.pathname === '/authorize'
        || url.pathname === '/token';
      if (oauthPath) {
        if (!isAllowedHost(req.headers.host, options.allowedHosts)) {
          sendJson(res, 403, {
            error: { code: 'FORBIDDEN_HOST', message: `host not allowed: ${req.headers.host ?? '<missing>'}` },
          });
          return;
        }
        if (options.oauth !== undefined) {
          const baseUrl = options.oauth.baseUrl ?? `http://${req.headers.host ?? '127.0.0.1:8787'}`;
          if (
            await handleOAuthRoutes(req, res, url, {
              store: options.oauth.store,
              baseUrl,
              ...(options.oauth.listBindings === undefined ? {} : { listBindings: options.oauth.listBindings }),
              ...(options.oauth.hasBinding === undefined ? {} : { hasBinding: options.oauth.hasBinding }),
            })
          ) {
            return;
          }
        }
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown path' } });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true, version: VERSION, ...(options.health?.() ?? {}) });
        return;
      }

      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
        if (options.admin !== undefined && (await options.admin(req, res, url))) return;
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown admin route' } });
        return;
      }

      if (url.pathname !== '/mcp') {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'unknown path' } });
        return;
      }

      if (req.method === 'GET') {
        sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'GET /mcp is not enabled' } }, { allow: 'POST, DELETE' });
        return;
      }

      if (req.method === 'DELETE') {
        const sessionId = sessionHeaderOf(req);
        if (sessionId === undefined) {
          sendJson(res, 400, { error: { code: 'MISSING_SESSION', message: 'Mcp-Session-Id is required' } });
          return;
        }
        const deleted = await options.sessions.delete(sessionId);
        if (deleted) {
          res.writeHead(204);
          res.end();
        } else {
          sendJson(res, 404, { error: { code: 'SESSION_NOT_FOUND', message: 'unknown session' } });
        }
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, { error: { code: 'METHOD_NOT_ALLOWED', message: 'use POST /mcp' } }, { allow: 'POST, DELETE' });
        return;
      }

      let message: unknown;
      try {
        message = JSON.parse(await readBody(req));
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: { code: 'BODY_TOO_LARGE', message: 'request body exceeds 1 MiB' } });
          return;
        }
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'parse error' },
        });
        return;
      }

      const method = methodOf(message);

      // Streamable HTTP transport (2025-06-18 and later revisions): an invalid or
      // unsupported MCP-Protocol-Version is a 400; a missing one is accepted. The
      // 2026-07-28 transport page was not reviewed, so this follows the earlier rule.
      // Every known revision passes, because a legacy client may keep sending the one
      // it asked for after initialize. `initialize` and `server/discover` are exempt:
      // they negotiate the version themselves (body fallback, `_meta` pin) and answer
      // in JSON-RPC, so a client probing with a newer revision is not cut off with a 400.
      const protocolVersion = headerOf(req, 'mcp-protocol-version');
      if (
        method !== 'initialize'
        && method !== 'server/discover'
        && protocolVersion !== undefined
        && !KNOWN_PROTOCOL_VERSIONS.includes(protocolVersion)
      ) {
        sendJson(res, 400, {
          error: {
            code: 'UNSUPPORTED_PROTOCOL_VERSION',
            message: `unsupported MCP-Protocol-Version: ${protocolVersion}`,
            supportedVersions: [...KNOWN_PROTOCOL_VERSIONS],
          },
        });
        return;
      }
      const requestedId = sessionHeaderOf(req);

      // Only legacy clients have a transport session (MCP 2026-07-28 retired
      // `Mcp-Session-Id`): `initialize` opens one once the caller is authenticated,
      // a session header resumes one. Every other request is modern: no session is
      // created or echoed, and its scope is the client key derived from the resolved
      // identity below. Strict mode admits only bound clients, so there ownership is
      // the binding.
      let legacySession: TransportSession | null = null;
      if (requestedId !== undefined) {
        legacySession = await options.sessions.touch(requestedId);
        if (legacySession === null) {
          sendJson(res, 404, { error: { code: 'SESSION_NOT_FOUND', message: 'session expired or unknown' } });
          return;
        }
      }
      let transportId = legacySession?.id ?? '';
      // One id per HTTP request: protocol frames pair on it, not on the client's JSON-RPC id.
      const rid = randomUUID();

      // A client that aborts the HTTP request closes the response before the
      // server ends it; log it so cancellation behavior can be observed.
      res.on('close', () => {
        if (res.writableEnded) return;
        log('response closed before completion', {
          level: 'warn',
          scope: 'mcp',
          mcp: transportId,
          method: method ?? 'unknown',
        });
      });

      const info = parseClientInfo(message);
      const authorization = req.headers.authorization ?? null;
      const outcome = await resolveIdentity(
        {
          authorization,
          client: info.label,
          clientName: info.name,
          clientVersion: info.version,
        },
        options.identity,
      );
      if (!outcome.ok) {
        // RFC 9728 §5: the challenge points at the protected-resource metadata
        // so an OAuth-capable client can discover the authorization server.
        const challenge =
          options.oauth === undefined
            ? outcome.wwwAuthenticate
            : outcome.wwwAuthenticate === 'Bearer'
              ? `Bearer resource_metadata="${options.oauth.baseUrl ?? `http://${req.headers.host ?? '127.0.0.1:8787'}`}/.well-known/oauth-protected-resource"`
              : `${outcome.wwwAuthenticate}, resource_metadata="${options.oauth.baseUrl ?? `http://${req.headers.host ?? '127.0.0.1:8787'}`}/.well-known/oauth-protected-resource"`;
        sendJson(
          res,
          outcome.status,
          { error: outcome.error },
          { 'www-authenticate': challenge },
        );
        return;
      }

      if (legacySession === null && requestedId === undefined && method === 'initialize') {
        try {
          const session = options.sessions.create('legacy', {
            onClose: async (reason) => {
              log(`transport closed (${reason})`, { scope: 'mcp', mcp: session.id });
              // DELETE /mcp and idle expiry both land here: drop the transport's
              // unbound exec sessions, their workers/serve handles and tasks.
              // Bound clients keep their execution sessions across transports.
              await options.gateway.destroyTransport(session.id);
              options.tasks.clearOwner(session.id);
            },
          });
          legacySession = session;
        } catch (error) {
          if (!(error instanceof TransportSessionLimitError)) throw error;
          sendJson(res, 503, {
            error: { code: 'TOO_MANY_SESSIONS', message: `too many live transport sessions (limit ${error.limit})` },
          });
          return;
        }
      }
      const sessionHeader: Record<string, string> =
        legacySession === null ? {} : { 'mcp-session-id': legacySession.id };
      transportId = legacySession?.id ?? clientKeyFor(outcome);
      const identity = toRequestIdentity(outcome, { mcp: transportId });
      // The admin client list shows live legacy sessions only; modern client keys
      // would just accumulate here, so they are not reported.
      if (legacySession !== null) options.onSessionActivity?.(transportId, identity);
      const messageId = (message as { id?: unknown }).id;
      options.frames?.recordIn({
        rid,
        mcp: transportId,
        identity: identity.identity,
        binding: identity.binding,
        client: identity.client,
        clientName: identity.clientName ?? '',
        clientVersion: identity.clientVersion ?? '',
        id: typeof messageId === 'string' || typeof messageId === 'number' ? messageId : null,
        method: method ?? 'unknown',
        params: (message as { params?: unknown }).params,
      });
      const context: McpContext = {
        identity,
        gateway: options.gateway,
        catalog: options.catalog,
        tasks: options.tasks,
        // A binding configured as Kiro keeps the complete-result path even if the
        // request declared tasks; everything else follows the per-request declaration.
        tasksDeclared: declaredTasks(message) && identity.agent !== 'kiro',
        transportId,
        requestId:
          typeof messageId === 'string' || typeof messageId === 'number' ? messageId : null,
        ...(options.reports === undefined ? {} : { reports: options.reports }),
        ...(options.scripts === undefined ? {} : { scripts: options.scripts }),
        ...(options.audit === undefined ? {} : { audit: options.audit }),
      };

      const started = Date.now();
      const response = await options.dispatcher.handle(message, context);
      log(`mcp ${method ?? 'notification'} -> ${response === null ? 202 : 200}`, {
        scope: 'mcp',
        mcp: transportId,
        client: identity.client,
        binding: identity.binding,
        method: method ?? 'notification',
        status: response === null ? 202 : 200,
        durMs: Date.now() - started,
      });
      if (response === null) {
        res.writeHead(202, sessionHeader);
        res.end();
        return;
      }
      options.frames?.recordOut({
        rid,
        mcp: transportId,
        id: typeof messageId === 'string' || typeof messageId === 'number' ? messageId : null,
        ...(method === null ? {} : { method }),
        ...('error' in response
          ? { error: response.error, ok: false }
          : { result: response.result, ok: true }),
      });
      sendJson(res, 200, response, sessionHeader);
    } catch (error) {
      log(`unhandled request error: ${(error as Error).message}`, { level: 'error', scope: 'mcp' });
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'INTERNAL', message: 'internal error' } });
      } else {
        res.end();
      }
    }
  });
}
