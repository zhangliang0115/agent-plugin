/**
 * Plugin configuration. `servers` is volatile so it shows up in DSH settings
 * under the row id `mcp-client` and can change without a restart. Header and
 * env values are settings secrets: the remote settings view omits them. @module
 */
import z from '@deepseek-ai/schemastery';
import { AUTH_TYPES, DEFAULT_TOOL_CALL_TIMEOUT_MS, JWT_ALGORITHMS } from '@zhangliang0115/mcp-client-core';
import type { AuthInput, ServerEntryInput } from '@zhangliang0115/mcp-client-core';

/** A volatile config value as Cordis hands it to `apply`. */
export interface VolatileValue<T> {
  get(): T;
}

export interface ServerEntryConfig {
  /** Which transport the server uses. */
  transport: 'stdio' | 'streamable-http';
  /** stdio: executable used to start the server. */
  command?: string;
  /** stdio: arguments, passed without shell interpolation. */
  args?: string[];
  /** stdio: extra environment on top of the scrubbed parent environment. Values are hidden from the settings view. */
  env?: Record<string, string>;
  /** stdio: working directory of the child process. */
  cwd?: string;
  /** streamable-http: MCP endpoint URL. */
  url?: string;
  /** streamable-http: extra request headers (for example `Authorization`). Values are literal and hidden from the settings view. */
  headers?: Record<string, string>;
  /** Whether to connect this server. */
  enabled?: boolean;
  /** Timeout of each request to this server in milliseconds; a task is bounded only by the caller's cancellation. */
  toolCallTimeoutMs?: number;
  /** Kebab-case prefix of skill names from this server; defaults to the server key. */
  skillPrefix?: string;
  /**
   * streamable-http: non-interactive OAuth (`client_credentials`). Secrets are
   * named by `*Ref` fields and resolved through DSH credentials, falling back to
   * the process environment; the configuration never holds a secret value.
   */
  auth?: AuthInput;
  /** Open `subscriptions/listen` for this server. Absent: the plugin-level `listen`. */
  listen?: boolean;
  /** Publish this server's MCP skills. Absent: the plugin-level `skills`. */
  skills?: boolean;
}

export interface PluginConfig {
  /** MCP servers keyed by name; the key becomes the `mcp__<name>__` tool namespace. */
  servers: VolatileValue<Record<string, ServerEntryConfig>>;
  /** Default of each server's `listen`: open `subscriptions/listen` for list changes the server advertises. */
  listen: boolean;
  /** Default of each server's `skills`: publish MCP skills (`io.modelcontextprotocol/skills`) to the DSH skill registry. */
  skills: boolean;
}

/**
 * Strings inside `args`, `env` and `headers` may be absent (`!!js
 * process.env.X` with `X` unset) without failing the whole plugin config;
 * core skips that one server and logs the field path.
 */
const MaybeString = z.string();
/** A header or env value: may be absent like {@link MaybeString}, and never sent to a settings page. */
const SecretString = z.string().role('secret');

const EntrySchema = z.object({
  transport: z.union(['stdio', 'streamable-http']).required(),
  command: z.string(),
  args: z.array(MaybeString),
  env: z.dict(SecretString),
  cwd: z.string(),
  url: z.string(),
  headers: z.dict(SecretString),
  enabled: z.boolean().default(true),
  toolCallTimeoutMs: z.natural().min(1).default(DEFAULT_TOOL_CALL_TIMEOUT_MS),
  skillPrefix: z.string(),
  auth: z.object({
    type: z.union([...AUTH_TYPES]),
    clientId: z.string(),
    issuer: z.string(),
    scope: z.string(),
    clientSecretRef: z.string(),
    privateKeyRef: z.string(),
    algorithm: z.union([...JWT_ALGORITHMS]),
    assertionRef: z.string(),
  }),
  listen: z.boolean(),
  skills: z.boolean(),
});

export const Config = z.object({
  servers: z.dict(EntrySchema).default({}).volatile(),
  listen: z.boolean().default(true),
  skills: z.boolean().default(true),
}) as unknown as ((input: unknown) => { servers: unknown; listen: boolean; skills: boolean });

/** Drop fields the schema left undefined so core sees only what was written. */
export function toEntryInput(entry: ServerEntryConfig): ServerEntryInput {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry)) if (v !== undefined) out[k] = v;
  // The schema fills an absent `auth` object with `{}`; that means "no auth".
  if (out.auth !== undefined) {
    const auth = Object.fromEntries(Object.entries(out.auth as Record<string, unknown>).filter(([, v]) => v !== undefined));
    if (Object.keys(auth).length === 0) delete out.auth;
    else out.auth = auth;
  }
  return out as unknown as ServerEntryInput;
}
