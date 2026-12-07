/** Client identity for `/mcp`: token → `client_bindings` row, with the frozen loose/strict matrix. @module */
import type { AgentKind, RequestIdentity } from '../ports.ts';

import { parseBearer, sha256Hex, timingSafeEqualString } from './tokens.ts';

/** Default is loose: a missing token is `unbound`, never a global-token identity. */
export type AuthMode = 'loose' | 'strict';

/** The subset of a `client_bindings` row that the MCP layer needs. */
export interface ClientBinding {
  id: string;
  label?: string;
  /** Configured agent family; `null` keeps the standard result path. */
  agent?: AgentKind | null;
  /** SHA-256 hex of the plaintext token; the store looks rows up by it. */
  tokenHash?: string;
  defaultWorkspace?: string | null;
  allowedServers?: readonly string[] | null;
  allowedTags?: readonly string[] | null;
}

/** Per-request lookup that receives the SHA-256 hex of the presented token. */
export interface TokenHashLookup {
  findByTokenHash(
    tokenHash: string,
  ): ClientBinding | null | undefined | Promise<ClientBinding | null | undefined>;
}

/** Per-request lookup that receives the plaintext token and hashes it itself (repository style). */
export interface TokenLookup {
  findByToken(
    token: string,
  ): ClientBinding | null | undefined | Promise<ClientBinding | null | undefined>;
}

/**
 * Called for every `/mcp` request, so deleted/rotated bindings stop working at once.
 * `findByTokenHash` wins when both methods exist.
 */
export type ClientBindingLookup = TokenHashLookup | TokenLookup;

export interface IdentityRequest {
  authorization?: string | null;
  /**
   * Client-reported `clientInfo` label (`name/version`). Never authenticates anyone; used for
   * audit display only.
   */
  client?: string;
  /**
   * Parsed `clientInfo.name`. Never authenticates anyone. Shown in audit, and in loose mode
   * also an input of the modern client key ({@link clientKeyFor}), so unbound clients with the
   * same credential and the same self-reported name share an owner.
   */
  clientName?: string;
  /** Parsed `clientInfo.version`; empty when the client reported none. */
  clientVersion?: string;
}

export interface IdentityConfig {
  mode?: AuthMode;
  /** Global `mcp-token`; loose mode maps it to `unbound`, strict mode rejects it. */
  globalToken?: string | null;
  bindings: ClientBindingLookup;
  /** Access tokens issued by the local OAuth authorization server. */
  oauth?: {
    inspect(token: string): { clientId: string; bindingId: string | null } | undefined;
    /** Resolves the binding chosen on the consent page into the full row. */
    lookupBinding?(id: string): ClientBinding | null | Promise<ClientBinding | null>;
  };
}

export type IdentityReason = 'client_token' | 'global_token' | 'oauth_token' | 'no_token';

export type IdentityFailureReason =
  | 'missing_token'
  | 'malformed_token'
  | 'unknown_token'
  | 'global_token_disabled'
  | 'unbound_client';

export interface IdentityAllowed {
  ok: true;
  identity: 'bound' | 'unbound';
  /** Full binding row when `identity === 'bound'`; null for unbound clients. */
  binding: ClientBinding | null;
  reason: IdentityReason;
  client: string;
  clientName: string;
  clientVersion: string;
  /** OAuth client id when the request carried a local OAuth access token. */
  oauthClientId?: string;
}

/**
 * 401 for a missing or invalid credential; 403 (`insufficient_scope`, RFC 6750 §3.1) for a
 * valid OAuth token that has no client binding while strict mode requires one.
 */
export interface IdentityDenied {
  ok: false;
  status: 401 | 403;
  error: { code: 'UNAUTHORIZED' | 'FORBIDDEN'; message: string; reason: IdentityFailureReason };
  wwwAuthenticate: string;
}

/** Body message for {@link IdentityFailureReason} `unbound_client`: what is missing and how to bind. */
export const BINDING_REQUIRED_MESSAGE =
  'strict auth requires a client binding, and this OAuth token has none (it was authorized ' +
  'without choosing a binding, or its binding was deleted). Bind the client in one of two ways: ' +
  're-run authorization from the MCP client and choose a binding on the consent page; or create ' +
  'a client binding on the clients tab of the admin UI (/admin) and send its client token as ' +
  '"Authorization: Bearer <client-token>". OAuth authorization only accepts loopback ' +
  'connections, so remote clients connecting directly can only use a client token.';

export type IdentityOutcome = IdentityAllowed | IdentityDenied;

/**
 * Applies the credential matrix from protocol.md §2:
 *
 * | Authorization | loose | strict |
 * |---|---|---|
 * | client token matching a binding | bound | bound |
 * | OAuth token with a live binding | bound | bound |
 * | OAuth token without a binding (none chosen, or deleted) | unbound | 403 |
 * | global `mcp-token` | unbound | 401 |
 * | none | unbound | 401 |
 * | unknown / malformed token | 401 | 401 |
 *
 * So in strict mode every allowed request is bound.
 */
export async function resolveIdentity(
  request: IdentityRequest,
  config: IdentityConfig,
): Promise<IdentityOutcome> {
  const mode = config.mode ?? 'loose';
  const client = request.client ?? '';
  const clientName = request.clientName ?? '';
  const clientVersion = request.clientVersion ?? '';
  const bearer = parseBearer(request.authorization);

  if (bearer.kind === 'none') {
    if (mode === 'strict') return deny('missing_token', 'a client token is required in strict mode');
    return allow({
      identity: 'unbound',
      binding: null,
      reason: 'no_token',
      client,
      clientName,
      clientVersion,
    });
  }

  if (bearer.kind === 'invalid') {
    return deny('malformed_token', 'the Authorization header is not a valid bearer token');
  }

  if (config.globalToken && timingSafeEqualString(bearer.token, config.globalToken)) {
    if (mode === 'strict') {
      return deny('global_token_disabled', 'the global mcp-token is not accepted in strict mode');
    }
    return allow({
      identity: 'unbound',
      binding: null,
      reason: 'global_token',
      client,
      clientName,
      clientVersion,
    });
  }

  const tokenHash = sha256Hex(bearer.token);
  const binding = await findBinding(config.bindings, bearer.token, tokenHash);
  if (binding === null || binding === undefined || typeof binding.id !== 'string' || binding.id === '') {
    const oauth = config.oauth?.inspect(bearer.token);
    if (oauth !== undefined) {
      // The consent page may have attached a binding. Without a live one the token
      // is unbound: accepted in loose mode, refused with 403 in strict mode.
      if (oauth.bindingId !== null && config.oauth?.lookupBinding !== undefined) {
        const bound = await config.oauth.lookupBinding(oauth.bindingId);
        if (bound !== null && bound !== undefined && typeof bound.id === 'string' && bound.id !== '') {
          return allow({
            identity: 'bound',
            binding: bound,
            reason: 'oauth_token',
            client,
            clientName,
            clientVersion,
            oauthClientId: oauth.clientId,
          });
        }
      }
      if (mode === 'strict') return denyUnbound();
      return allow({
        identity: 'unbound',
        binding: null,
        reason: 'oauth_token',
        client,
        clientName,
        clientVersion,
        oauthClientId: oauth.clientId,
      });
    }
    return deny('unknown_token', 'unknown client token');
  }
  // The store is expected to match on the token; verify the stored hash again in constant time.
  if (binding.tokenHash !== undefined && !timingSafeEqualString(binding.tokenHash, tokenHash)) {
    return deny('unknown_token', 'unknown client token');
  }

  return allow({
    identity: 'bound',
    binding,
    reason: 'client_token',
    client,
    clientName,
    clientVersion,
  });
}

async function findBinding(
  lookup: ClientBindingLookup,
  token: string,
  tokenHash: string,
): Promise<ClientBinding | null | undefined> {
  if ('findByTokenHash' in lookup) return lookup.findByTokenHash(tokenHash);
  if ('findByToken' in lookup) return lookup.findByToken(token);
  throw new TypeError('client binding lookup needs findByTokenHash or findByToken');
}

/** Prefix of a derived client key; distinct from the `mcp_` transport-session ids. */
export const CLIENT_KEY_PREFIX = 'ck_';

/**
 * Scope of a modern (`server/discover`) request, which carries no `Mcp-Session-Id`
 * (MCP 2026-07-28). It stands where the transport-session id stands for legacy clients:
 * `RequestIdentity.mcp`.
 *
 * Ownership only depends on it in loose mode (no auth), where it is the task and
 * execution-session owner of an unbound client. Strict mode admits only bound clients,
 * whose owner is the binding; there the key is diagnostic only.
 *
 * Inputs: the credential class (binding id, OAuth client id, global token, or none) and
 * `clientInfo.name`. The version is left out so a client upgrade keeps its tasks; an OAuth
 * client id is used instead of the access token so a token refresh keeps them too. No token
 * material enters the hash: the key is shown in audit and the admin client list. The client
 * name is self-reported, so it only separates clients that already share one credential.
 */
export function clientKeyFor(outcome: IdentityAllowed): string {
  const subject =
    outcome.binding !== null
      ? `binding\u0000${outcome.binding.id}`
      : outcome.reason === 'oauth_token'
        ? `oauth\u0000${outcome.oauthClientId ?? ''}`
        : outcome.reason === 'global_token'
          ? 'global'
          : 'none';
  const digest = sha256Hex(`repl-server/client-key\u0000${subject}\u0000${outcome.clientName}`);
  return `${CLIENT_KEY_PREFIX}${digest.slice(0, 32)}`;
}

export interface IdentityIds {
  /**
   * Request scope: the `Mcp-Session-Id` of a legacy transport session, or the
   * {@link clientKeyFor} key of a modern request.
   */
  mcp: string;
  /** Exec-session id once one exists. */
  exec?: string;
}

/** Projects a successful resolution into the executor's `RequestIdentity` shape. */
export function toRequestIdentity(outcome: IdentityAllowed, ids: IdentityIds): RequestIdentity {
  const identity: RequestIdentity = {
    identity: outcome.identity,
    binding: outcome.binding?.id ?? null,
    client: outcome.client,
    clientName: outcome.clientName,
    clientVersion: outcome.clientVersion,
    agent: outcome.binding?.agent ?? null,
    mcp: ids.mcp,
  };
  if (ids.exec !== undefined) identity.exec = ids.exec;
  return identity;
}

function allow(
  fields: Pick<
    IdentityAllowed,
    'identity' | 'binding' | 'reason' | 'client' | 'clientName' | 'clientVersion' | 'oauthClientId'
  >,
): IdentityAllowed {
  return { ok: true, ...fields };
}

/**
 * Strict mode, valid OAuth token, no binding. `error_description` stays printable ASCII
 * without quotes or backslashes (RFC 6750 §3); the how-to-bind text is in the body.
 */
function denyUnbound(): IdentityDenied {
  return {
    ok: false,
    status: 403,
    error: { code: 'FORBIDDEN', message: BINDING_REQUIRED_MESSAGE, reason: 'unbound_client' },
    wwwAuthenticate:
      'Bearer error="insufficient_scope", error_description="client binding required in strict mode"',
  };
}

function deny(reason: IdentityFailureReason, message: string): IdentityDenied {
  return {
    ok: false,
    status: 401,
    error: { code: 'UNAUTHORIZED', message, reason },
    wwwAuthenticate: reason === 'missing_token' ? 'Bearer' : 'Bearer error="invalid_token"',
  };
}
