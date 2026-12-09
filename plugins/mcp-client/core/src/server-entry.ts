/**
 * Server entries this plugin connects to, and the rule that keeps a server
 * from being connected twice (once by DSH's built-in client, once here).
 * @module
 */
import { normalizeAuth } from './auth-rules.ts';
import type { AuthInput, ServerAuth } from './auth-rules.ts';

/** The only protocol revision this client speaks. */
export const PROTOCOL_VERSION = '2026-07-28';

/** Per-request timeout for tool calls; equals code-mode's `run_code` `timeoutMs`. */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 120_000;

/** Same pattern as DSH's `SERVER_NAME_PATTERN`; keeps tool names within the 64-character budget. */
export const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * A configured string has no value: in DSH settings this is typically
 * `!!js process.env.X` with `X` unset. The server is skipped; the message
 * names the field and never a value.
 */
export class MissingValueError extends Error {
  readonly server: string;
  readonly field: string;
  constructor(server: string, field: string) {
    super(`servers.${server}.${field}: no value (for example an unset environment variable); this server is skipped`);
    this.name = 'MissingValueError';
    this.server = server;
    this.field = field;
  }
}

/** Throw `MissingValueError` for the first `undefined` or `null` value in a string map or list. */
function requireValues(server: string, field: string, value: Readonly<Record<string, unknown>> | readonly unknown[] | undefined): void {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    value.forEach((v, i) => { if (v === undefined || v === null) throw new MissingValueError(server, `${field}[${i}]`); });
    return;
  }
  for (const [k, v] of Object.entries(value)) if (v === undefined || v === null) throw new MissingValueError(server, `${field}.${k}`);
}

/** One configured server as written in settings. */
export interface ServerEntryInput {
  transport: 'stdio' | 'streamable-http';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
  toolCallTimeoutMs?: number;
  /** Prefix for skill names from this server; defaults to the server key. */
  skillPrefix?: string;
  /** streamable-http: non-interactive OAuth; absent means no OAuth. */
  auth?: AuthInput;
  /** Open `subscriptions/listen` for this server; absent means the plugin-level default. */
  listen?: boolean;
  /** Publish this server's MCP skills; absent means the plugin-level default. */
  skills?: boolean;
}

/** Plugin-level values an entry falls back to. */
export interface EntryDefaults {
  readonly listen: boolean;
  readonly skills: boolean;
}

const DEFAULTS: EntryDefaults = { listen: true, skills: true };

/** A validated entry with defaults filled in. */
export interface ServerEntry {
  readonly transport: 'stdio' | 'streamable-http';
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly toolCallTimeoutMs: number;
  readonly protocolVersion: string;
  readonly skillPrefix: string;
  /** Whether to open `subscriptions/listen`. */
  readonly listen: boolean;
  /** Whether to publish the server's MCP skills. */
  readonly skills: boolean;
  /** Present only when configured, so an entry without auth serializes as before. */
  readonly auth?: ServerAuth;
}

/**
 * Validate one entry and fill defaults. Throws with the offending field.
 * @param name - server key; becomes the `mcp__<name>__` tool namespace.
 * @param input - entry as written in settings.
 * @param defaults - plugin-level `listen` and `skills`, used when the entry leaves them out.
 */
export function normalizeEntry(name: string, input: ServerEntryInput, defaults: EntryDefaults = DEFAULTS): ServerEntry {
  const path = `servers.${name}`;
  if (!SERVER_NAME_PATTERN.test(name)) throw new Error(`${path}: server name must match ${String(SERVER_NAME_PATTERN)}`);
  for (const field of ['command', 'cwd', 'url'] as const) {
    if (field in input && input[field] === null) throw new MissingValueError(name, field);
  }
  requireValues(name, 'headers', input.headers);
  requireValues(name, 'env', input.env);
  requireValues(name, 'args', input.args);
  const entry: ServerEntry = {
    transport: input.transport,
    command: input.command ?? '',
    args: input.args ?? [],
    env: input.env ?? {},
    cwd: input.cwd ?? '',
    url: input.url ?? '',
    headers: input.headers ?? {},
    enabled: input.enabled ?? true,
    toolCallTimeoutMs: input.toolCallTimeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS,
    protocolVersion: PROTOCOL_VERSION,
    skillPrefix: input.skillPrefix ?? name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    listen: input.listen ?? defaults.listen,
    skills: input.skills ?? defaults.skills,
  };
  if (!Number.isInteger(entry.toolCallTimeoutMs) || entry.toolCallTimeoutMs < 1) {
    throw new Error(`${path}.toolCallTimeoutMs: must be a positive integer`);
  }
  if (entry.transport === 'stdio') {
    if (entry.command === '') throw new Error(`${path}: a stdio server requires "command"`);
    if (entry.url !== '') throw new Error(`${path}: "url" is not a stdio field`);
    if (Object.keys(entry.headers).length > 0) throw new Error(`${path}: "headers" is not a stdio field`);
  } else if (entry.transport === 'streamable-http') {
    if (entry.url === '') throw new Error(`${path}: a streamable-http server requires "url"`);
    if (entry.command !== '' || entry.args.length > 0 || Object.keys(entry.env).length > 0 || entry.cwd !== '') {
      throw new Error(`${path}: "command", "args", "env" and "cwd" are stdio fields`);
    }
    try {
      new URL(entry.url);
    } catch {
      throw new Error(`${path}.url: not a valid URL`);
    }
  } else {
    throw new Error(`${path}.transport: must be "stdio" or "streamable-http"`);
  }
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.skillPrefix)) {
    throw new Error(`${path}.skillPrefix: must be kebab-case`);
  }
  if (input.auth === undefined) return entry;
  if (entry.transport !== 'streamable-http') throw new Error(`${path}.auth: only a streamable-http server can use OAuth`);
  if (Object.keys(entry.headers).some((h) => h.toLowerCase() === 'authorization')) {
    throw new Error(`${path}.auth: remove headers.authorization; OAuth sets the Authorization header`);
  }
  return { ...entry, auth: normalizeAuth(`${path}.auth`, input.auth) };
}

/** What this plugin learns about a server that DSH's `mcp-manager` runs. */
export interface ManagerServer {
  readonly name: string;
  readonly enabled: boolean;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
}

/** One of our servers that must not connect, and why. */
export interface Conflict {
  readonly name: string;
  readonly reason: string;
  /** The mcp-manager server that already runs it. */
  readonly server: string;
  /** Whether the name or the endpoint matched. */
  readonly kind: 'name' | 'endpoint';
}

/**
 * Find our servers that `mcp-manager` already runs: same key (tool names would
 * collide) or same endpoint (the server would be connected twice).
 * @param ours - this plugin's enabled entries.
 * @param managed - the manager's servers.
 */
export function findManagerConflicts(ours: Readonly<Record<string, ServerEntry>>, managed: readonly ManagerServer[]): Conflict[] {
  const live = managed.filter((m) => m.enabled);
  const conflicts: Conflict[] = [];
  for (const [name, entry] of Object.entries(ours)) {
    if (!entry.enabled) continue;
    const sameName = live.find((m) => m.name === name);
    if (sameName !== undefined) {
      conflicts.push({ name, server: name, kind: 'name', reason: `mcp-manager already runs a server named "${name}"; disable it there or rename this entry` });
      continue;
    }
    const key = endpointKey(entry);
    const sameEndpoint = live.find((m) => endpointKey(m) === key);
    if (sameEndpoint !== undefined) {
      conflicts.push({ name, server: sameEndpoint.name, kind: 'endpoint', reason: `mcp-manager server "${sameEndpoint.name}" already connects to the same endpoint; disable it there` });
    }
  }
  return conflicts;
}

function endpointKey(e: { url?: string; command?: string; args?: readonly string[] }): string {
  if (e.url !== undefined && e.url !== '') {
    try {
      const u = new URL(e.url);
      const host = u.hostname === 'localhost' || u.hostname === '[::1]' ? '127.0.0.1' : u.hostname;
      return `url:${u.protocol}//${host}:${u.port}${u.pathname.replace(/\/+$/, '')}`;
    } catch {
      return `url:${e.url}`;
    }
  }
  return `cmd:${e.command ?? ''}\0${(e.args ?? []).join('\0')}`;
}
