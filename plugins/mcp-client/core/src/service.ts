/**
 * The `mcpClient` service other plugins read (the MCP settings page, for
 * example): one view per configured server with its live state, and the
 * restart and probe operations. Free of the MCP SDK and of any host API, so a
 * consumer can import the types and the state mapping without the client. @module
 */

/** Cordis service key under which the host adapter provides {@link McpClientService}. */
export const MCP_CLIENT_SERVICE = 'mcpClient';

/** Event the host adapter emits, without arguments, after any server view changes. */
export const MCP_CLIENT_STATUS_EVENT = 'mcp-client/status';

/**
 * Live state of one configured server.
 * - `disabled`: `enabled: false` in settings.
 * - `invalid`: the entry fails validation; `reason` names the field.
 * - `skipped`: a value is missing, or mcp-manager already runs the same server (`conflict`).
 * - `connecting`: the first connection attempt is in progress.
 * - `retrying`: an attempt failed; the next one is scheduled.
 * - `connected`: tools are registered.
 * - `auth-rejected`: the authorization server refused the client credentials; no retry until they or the entry change.
 */
export type ClientServerState = 'disabled' | 'invalid' | 'skipped' | 'connecting' | 'retrying' | 'connected' | 'auth-rejected';

export const CLIENT_SERVER_STATES: readonly ClientServerState[] = ['disabled', 'invalid', 'skipped', 'connecting', 'retrying', 'connected', 'auth-rejected'];

/** The mcp-manager server that keeps one of ours from connecting. */
export interface ClientConflict {
  readonly server: string;
  readonly kind: 'name' | 'endpoint';
}

/** One configured server as the service reports it. */
export interface ClientServerView {
  readonly name: string;
  readonly transport: 'stdio' | 'streamable-http' | undefined;
  readonly enabled: boolean;
  readonly state: ClientServerState;
  /** Why the server is `invalid` or `skipped`. Names fields, never values. */
  readonly reason?: string;
  readonly conflict?: ClientConflict;
  /** Negotiated protocol revision once connected. */
  readonly protocolVersion?: string;
  /** Model-facing names (`mcp__<server>__<tool>`) of the registered tools. */
  readonly tools: readonly string[];
  /** Skills listed by the server, once known. */
  readonly skillCount?: number;
  /** Failed attempts since the last success. */
  readonly attempt?: number;
  /** Last connection error, with configured header and env values redacted. */
  readonly lastError?: string;
}

/** Result of a one-off connection made only to look at a server. */
export type ClientProbeResult =
  | { readonly ok: true; readonly protocolVersion: string | undefined; readonly tools: readonly string[]; readonly skillCount: number | undefined }
  | { readonly ok: false; readonly message: string };

/** The service. */
export interface McpClientService {
  /** Every configured server, in name order. */
  list(): ClientServerView[];
  /** Reconnect one live server with a fresh retry budget. Throws when the server is not live (disabled, invalid, skipped). */
  restart(name: string): Promise<void>;
  /** Open a separate connection with the server's current entry, list its tools and skills, and close it. */
  probe(name: string, signal?: AbortSignal): Promise<ClientProbeResult>;
}

/** Why a configured server is not run. */
export type EntryProblem =
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'missing-value'; readonly message: string }
  | { readonly kind: 'conflict'; readonly message: string; readonly conflict: ClientConflict };

/** What the runtime knows about a server it runs. */
export interface LiveFacts {
  readonly connected: boolean;
  readonly attempt: number;
  readonly tools: readonly string[];
  readonly protocolVersion?: string;
  readonly skillCount?: number;
  readonly lastError?: string;
  /** OAuth error code when the credentials were refused. */
  readonly rejected?: string;
}

/** Everything {@link serverView} needs about one configured server. */
export interface ServerFacts {
  readonly name: string;
  readonly transport: 'stdio' | 'streamable-http' | undefined;
  readonly enabled: boolean;
  readonly problem?: EntryProblem;
  readonly live?: LiveFacts;
  /** Configured header and env values to keep out of `reason` and `lastError`. */
  readonly secrets: readonly string[];
}

export const REDACTED_VALUE = '[redacted]';

/** Shortest value worth redacting; shorter strings would mangle ordinary text. */
const MIN_REDACT_LENGTH = 6;

/**
 * Replace each value (at least 6 characters long) in `text` with `[redacted]`.
 * @param text - message to clean.
 * @param values - configured values that must not appear.
 */
export function redactValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of [...values].filter((v) => v.length >= MIN_REDACT_LENGTH).sort((a, b) => b.length - a.length)) {
    out = out.split(value).join(REDACTED_VALUE);
  }
  return out;
}

/**
 * The view of one server. Precedence: disabled, then the entry problem, then
 * the runtime facts; a server the runtime has not reported yet is connecting.
 * @param facts - configuration and runtime facts.
 */
export function serverView(facts: ServerFacts): ClientServerView {
  const head = { name: facts.name, transport: facts.transport, enabled: facts.enabled };
  if (!facts.enabled) return { ...head, state: 'disabled', tools: [] };
  const clean = (text: string): string => redactValues(text, facts.secrets);
  const problem = facts.problem;
  if (problem !== undefined) {
    if (problem.kind === 'invalid') return { ...head, state: 'invalid', reason: clean(problem.message), tools: [] };
    const conflict = problem.kind === 'conflict' ? { conflict: { ...problem.conflict } } : {};
    return { ...head, state: 'skipped', reason: clean(problem.message), ...conflict, tools: [] };
  }
  const live = facts.live;
  if (live === undefined) return { ...head, state: 'connecting', tools: [] };
  const lastError = live.lastError === undefined ? {} : { lastError: clean(live.lastError) };
  if (live.connected) {
    return {
      ...head,
      state: 'connected',
      tools: [...live.tools],
      ...(live.protocolVersion === undefined ? {} : { protocolVersion: live.protocolVersion }),
      ...(live.skillCount === undefined ? {} : { skillCount: live.skillCount }),
    };
  }
  if (live.rejected !== undefined) return { ...head, state: 'auth-rejected', tools: [], attempt: live.attempt, ...lastError };
  if (live.attempt > 0) return { ...head, state: 'retrying', tools: [], attempt: live.attempt, ...lastError };
  return { ...head, state: 'connecting', tools: [], attempt: 0 };
}
