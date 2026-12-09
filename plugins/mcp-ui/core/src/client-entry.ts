/**
 * The add/edit form for mcp-client servers and the Settings path ops that
 * apply it. Header and env values of mcp-client are settings secrets: the page
 * receives only their keys, shows each as {@link KEEP_SECRET}, and writes field
 * by field so a value the user did not touch is never sent or replaced. A new
 * value may be written `${env:NAME}`, which is stored as the expression
 * `process.env.NAME` instead of text. Entry rules come from mcp-client's own
 * core, so the page and the client reject the same entries. @module
 */
import { AUTH_TYPES, CREDENTIAL_REF_PATTERN, normalizeEntry } from '@zhangliang0115/mcp-client-core/entry';
import type { AuthType } from '@zhangliang0115/mcp-client-core/entry';

export { JWT_ALGORITHMS } from '@zhangliang0115/mcp-client-core/entry';
import { formatKeyValueLines, parseKeyValueLines, parseLines } from './key-value-lines.ts';
import type { ServerTransport } from './server-entry.ts';

/** Settings namespace of mcp-client (its profile row id). */
export const CLIENT_NAMESPACE = 'mcp-client';

/** Shown in place of a stored secret; leaving it unchanged keeps the stored value. */
export const KEEP_SECRET = '••••••';

const ENV_REFERENCE = /^\$\{env:([^}]*)\}$/;
const MAX_TIMEOUT_MS = 2_147_483_647;

/** One path-addressed Settings edit. */
export interface ClientPathOp {
  readonly op: 'set' | 'unset';
  readonly path: readonly string[];
  readonly value?: unknown;
}

/** Which hidden keys an entry has, and whether each currently resolves to a value. */
export interface SecretKeys {
  readonly headers: Readonly<Record<string, boolean>>;
  readonly env: Readonly<Record<string, boolean>>;
}

/** One mcp-client entry as the redacted Settings view gives it. */
export interface ClientStoredEntry {
  readonly name: string;
  /** Effective entry without header and env values. */
  readonly value: Readonly<Record<string, unknown>>;
  readonly secrets: SecretKeys;
}

/** The mcp-client namespace, read from one Settings describe. */
export interface ClientNamespace {
  readonly revision: number;
  readonly entries: Readonly<Record<string, ClientStoredEntry>>;
}

/** A tri-state switch: follow the plugin-level value, or set it for this server. */
export type Override = 'default' | 'on' | 'off';

/** Text fields of the form. */
export interface ClientServerDraft {
  readonly name: string;
  readonly transport: ServerTransport;
  readonly command: string;
  readonly argsText: string;
  readonly envText: string;
  readonly cwd: string;
  readonly url: string;
  readonly headersText: string;
  readonly enabled: boolean;
  readonly toolCallText: string;
  readonly skillPrefix: string;
  readonly listen: Override;
  readonly skills: Override;
  readonly authType: 'none' | AuthType;
  readonly clientId: string;
  readonly issuer: string;
  readonly scope: string;
  readonly clientSecretRef: string;
  readonly privateKeyRef: string;
  readonly algorithm: string;
  readonly assertionRef: string;
}

/** A value to store: kept as is, a literal, or an environment reference. */
export type SecretInput = { readonly kind: 'keep' } | { readonly kind: 'text'; readonly text: string } | { readonly kind: 'env'; readonly name: string };

/** A validated form. Only fields the entry should hold are present. */
export interface ClientServerForm {
  readonly name: string;
  readonly transport: ServerTransport;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env: Readonly<Record<string, SecretInput>>;
  readonly cwd?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, SecretInput>>;
  readonly enabled: boolean;
  readonly toolCallTimeoutMs?: number;
  readonly skillPrefix?: string;
  readonly listen?: boolean;
  readonly skills?: boolean;
  readonly auth?: Readonly<Record<string, string>>;
}

/** One change that is not an edit of the whole form. */
export type ClientServerChange =
  | { readonly kind: 'remove'; readonly name: string }
  | { readonly kind: 'enabled'; readonly name: string; readonly enabled: boolean };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * Read the mcp-client namespace from one redacted describe entry.
 * @param ns - the namespace view: `value` without secrets, and the `secrets` sidecar.
 */
export function readClientNamespace(ns: { readonly ns?: string; readonly revision: number; readonly value: unknown; readonly secrets?: readonly { readonly path: readonly string[]; readonly set: boolean }[] }): ClientNamespace {
  const servers = isRecord(ns.value) && isRecord(ns.value.servers) ? ns.value.servers : {};
  const keys = new Map<string, { headers: Record<string, boolean>; env: Record<string, boolean> }>();
  for (const secret of ns.secrets ?? []) {
    const [root, name, field, key] = secret.path;
    if (root !== 'servers' || name === undefined || key === undefined || (field !== 'headers' && field !== 'env')) continue;
    const slot = keys.get(name) ?? { headers: {}, env: {} };
    slot[field][key] = secret.set;
    keys.set(name, slot);
  }
  const entries: Record<string, ClientStoredEntry> = {};
  for (const [name, value] of Object.entries(servers)) {
    if (!isRecord(value)) continue;
    entries[name] = { name, value, secrets: keys.get(name) ?? { headers: {}, env: {} } };
  }
  return { revision: ns.revision, entries };
}

/** A new stdio server with nothing set. */
export function emptyClientDraft(): ClientServerDraft {
  return {
    name: '', transport: 'stdio', command: '', argsText: '', envText: '', cwd: '', url: '', headersText: '', enabled: true,
    toolCallText: '', skillPrefix: '', listen: 'default', skills: 'default',
    authType: 'none', clientId: '', issuer: '', scope: '', clientSecretRef: '', privateKeyRef: '', algorithm: '', assertionRef: '',
  };
}

function overrideOf(value: unknown): Override {
  return value === true ? 'on' : value === false ? 'off' : 'default';
}

function maskedLines(keys: Readonly<Record<string, boolean>>): string {
  return formatKeyValueLines(Object.fromEntries(Object.keys(keys).map(key => [key, KEEP_SECRET])));
}

/**
 * Load a stored entry into the form. Hidden values appear as {@link KEEP_SECRET}.
 * @param entry - the stored entry.
 */
export function draftFromClientEntry(entry: ClientStoredEntry): ClientServerDraft {
  const v = entry.value;
  const auth = isRecord(v.auth) ? v.auth : {};
  const authType = (AUTH_TYPES as readonly string[]).includes(text(auth.type)) ? text(auth.type) as AuthType : 'none';
  return {
    name: entry.name,
    transport: v.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
    command: text(v.command),
    argsText: Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === 'string').join('\n') : '',
    envText: maskedLines(entry.secrets.env),
    cwd: text(v.cwd),
    url: text(v.url),
    headersText: maskedLines(entry.secrets.headers),
    enabled: v.enabled !== false,
    toolCallText: typeof v.toolCallTimeoutMs === 'number' ? String(v.toolCallTimeoutMs) : '',
    skillPrefix: text(v.skillPrefix),
    listen: overrideOf(v.listen),
    skills: overrideOf(v.skills),
    authType,
    clientId: text(auth.clientId),
    issuer: text(auth.issuer),
    scope: text(auth.scope),
    clientSecretRef: text(auth.clientSecretRef),
    privateKeyRef: text(auth.privateKeyRef),
    algorithm: text(auth.algorithm),
    assertionRef: text(auth.assertionRef),
  };
}

function secretInputs(textValue: string, field: 'headers' | 'env', existing: Readonly<Record<string, boolean>> | undefined, errors: string[]): Record<string, SecretInput> {
  const parsed = parseKeyValueLines(textValue);
  errors.push(...parsed.errors.map(e => `${field}：${e}`));
  const out: Record<string, SecretInput> = {};
  for (const [key, value] of Object.entries(parsed.value)) {
    if (value === KEEP_SECRET) {
      if (existing === undefined || !(key in existing)) errors.push(`${field}：「${key}」没有已保存的值，请填写新值`);
      out[key] = { kind: 'keep' };
      continue;
    }
    const env = ENV_REFERENCE.exec(value);
    if (env !== null) {
      const name = env[1] ?? '';
      if (!CREDENTIAL_REF_PATTERN.test(name)) errors.push(`${field}：「${key}」的环境变量名「${name}」不合法（字母、数字、_，不能以数字开头）`);
      out[key] = { kind: 'env', name };
      continue;
    }
    out[key] = { kind: 'text', text: value };
  }
  return out;
}

/** Fields each auth type carries besides `type`. */
const AUTH_FIELDS: Record<AuthType, readonly (keyof ClientServerDraft)[]> = {
  'client-credentials': ['clientId', 'issuer', 'scope', 'clientSecretRef'],
  'private-key-jwt': ['clientId', 'issuer', 'scope', 'privateKeyRef', 'algorithm'],
  'static-jwt': ['clientId', 'issuer', 'scope', 'assertionRef'],
};

function authOf(draft: ClientServerDraft): Record<string, string> | undefined {
  if (draft.authType === 'none') return undefined;
  const out: Record<string, string> = { type: draft.authType };
  for (const field of AUTH_FIELDS[draft.authType]) {
    const value = String(draft[field]).trim();
    if (value !== '') out[field] = value;
  }
  return out;
}

/** A stand-in that passes the client's string checks; the real value is never known here. */
const PLACEHOLDER = 'value';

/**
 * Validate the draft with the page rules and mcp-client's own entry rules.
 * @param draft - the text fields.
 * @param context - whether the server is new, and the names already configured.
 */
export function clientDraftToForm(
  draft: ClientServerDraft,
  context: { readonly isNew: boolean; readonly existing: readonly string[]; readonly stored?: ClientStoredEntry },
): { ok: true; form: ClientServerForm } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const name = draft.name.trim();
  if (name.includes('__')) errors.push('服务器名不能包含双下划线（会让工具名单误匹配其他服务器）');
  if (context.isNew && context.existing.includes(name)) errors.push(`mcp-client 已有名为「${name}」的服务器`);
  const isStdio = draft.transport === 'stdio';
  const headers = isStdio ? {} : secretInputs(draft.headersText, 'headers', context.stored?.secrets.headers, errors);
  const env = isStdio ? secretInputs(draft.envText, 'env', context.stored?.secrets.env, errors) : {};
  let toolCallTimeoutMs: number | undefined;
  if (draft.toolCallText.trim() !== '') {
    const value = Number(draft.toolCallText.trim());
    if (Number.isInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS) toolCallTimeoutMs = value;
    else errors.push('工具调用超时必须是 1 到 2147483647 之间的整数（毫秒），留空用默认 120000');
  }
  const args = isStdio ? parseLines(draft.argsText) : [];
  const auth = isStdio ? undefined : authOf(draft);
  const form: ClientServerForm = {
    name,
    transport: draft.transport,
    ...(isStdio && draft.command.trim() !== '' ? { command: draft.command.trim() } : {}),
    ...(args.length > 0 ? { args } : {}),
    env,
    ...(isStdio && draft.cwd.trim() !== '' ? { cwd: draft.cwd.trim() } : {}),
    ...(!isStdio && draft.url.trim() !== '' ? { url: draft.url.trim() } : {}),
    headers,
    enabled: draft.enabled,
    ...(toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs }),
    ...(draft.skillPrefix.trim() === '' ? {} : { skillPrefix: draft.skillPrefix.trim() }),
    ...(draft.listen === 'default' ? {} : { listen: draft.listen === 'on' }),
    ...(draft.skills === 'default' ? {} : { skills: draft.skills === 'on' }),
    ...(auth === undefined ? {} : { auth }),
  };
  try {
    const placeholders = (inputs: Readonly<Record<string, SecretInput>>): Record<string, string> =>
      Object.fromEntries(Object.keys(inputs).map(key => [key, PLACEHOLDER]));
    normalizeEntry(name, {
      transport: form.transport,
      ...(form.command === undefined ? {} : { command: form.command }),
      ...(form.args === undefined ? {} : { args: [...form.args] }),
      env: placeholders(form.env),
      ...(form.cwd === undefined ? {} : { cwd: form.cwd }),
      ...(form.url === undefined ? {} : { url: form.url }),
      headers: placeholders(form.headers),
      enabled: form.enabled,
      ...(form.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: form.toolCallTimeoutMs }),
      ...(form.skillPrefix === undefined ? {} : { skillPrefix: form.skillPrefix }),
      ...(form.auth === undefined ? {} : { auth: { ...form.auth, type: form.auth.type ?? '' } }),
    });
  } catch (error) {
    errors.push(`mcp-client 校验：${error instanceof Error ? error.message : String(error)}`);
  }
  return errors.length === 0 ? { ok: true, form } : { ok: false, errors };
}

function storedValue(input: SecretInput): unknown {
  return input.kind === 'env' ? { __jsExpr: `process.env.${input.name}` } : input.kind === 'text' ? input.text : undefined;
}

function wholeEntry(form: ClientServerForm): Record<string, unknown> {
  const out: Record<string, unknown> = { transport: form.transport };
  if (form.command !== undefined) out.command = form.command;
  if (form.args !== undefined) out.args = [...form.args];
  if (Object.keys(form.env).length > 0) out.env = Object.fromEntries(Object.entries(form.env).map(([k, v]) => [k, storedValue(v)]));
  if (form.cwd !== undefined) out.cwd = form.cwd;
  if (form.url !== undefined) out.url = form.url;
  out.enabled = form.enabled;
  if (Object.keys(form.headers).length > 0) out.headers = Object.fromEntries(Object.entries(form.headers).map(([k, v]) => [k, storedValue(v)]));
  if (form.toolCallTimeoutMs !== undefined) out.toolCallTimeoutMs = form.toolCallTimeoutMs;
  if (form.skillPrefix !== undefined) out.skillPrefix = form.skillPrefix;
  if (form.listen !== undefined) out.listen = form.listen;
  if (form.skills !== undefined) out.skills = form.skills;
  if (form.auth !== undefined) out.auth = { ...form.auth };
  return out;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The ops that write a validated form. A new server is one `set` of the whole
 * entry; an edit sets or unsets each changed field, and touches a hidden key
 * only when it was replaced or removed.
 * @param form - from {@link clientDraftToForm}.
 * @param stored - the stored entry when editing; undefined for a new server.
 */
export function clientEntryOps(form: ClientServerForm, stored: ClientStoredEntry | undefined): ClientPathOp[] {
  const base = ['servers', form.name];
  if (stored === undefined) return [{ op: 'set', path: base, value: wholeEntry(form) }];
  const ops: ClientPathOp[] = [];
  const previous = stored.value;
  const field = (key: string, next: unknown, fallback?: unknown): void => {
    const before = previous[key];
    if (next === undefined) {
      if (before !== undefined && !sameJson(before, fallback)) ops.push({ op: 'unset', path: [...base, key] });
      return;
    }
    if (!sameJson(before, next)) ops.push({ op: 'set', path: [...base, key], value: next });
  };
  const keyed = (key: 'headers' | 'env', next: Readonly<Record<string, SecretInput>>): void => {
    for (const [k, input] of Object.entries(next)) {
      if (input.kind === 'keep') continue;
      ops.push({ op: 'set', path: [...base, key, k], value: storedValue(input) });
    }
    for (const k of Object.keys(stored.secrets[key])) {
      if (!(k in next)) ops.push({ op: 'unset', path: [...base, key, k] });
    }
  };
  field('transport', form.transport);
  field('command', form.command, '');
  field('url', form.url, '');
  field('args', form.args, []);
  field('cwd', form.cwd, '');
  keyed('env', form.env);
  keyed('headers', form.headers);
  field('enabled', form.enabled);
  // The schema reports the default 120000 for an unset timeout; leaving the box empty keeps whatever is stored.
  if (form.toolCallTimeoutMs !== undefined) field('toolCallTimeoutMs', form.toolCallTimeoutMs);
  field('skillPrefix', form.skillPrefix);
  field('listen', form.listen);
  field('skills', form.skills);
  const previousAuth = isRecord(previous.auth) && typeof previous.auth.type === 'string' ? previous.auth : undefined;
  if (form.auth === undefined) {
    if (previousAuth !== undefined) ops.push({ op: 'unset', path: [...base, 'auth'] });
  } else if (!sameJson(previousAuth, form.auth)) {
    ops.push({ op: 'set', path: [...base, 'auth'], value: { ...form.auth } });
  }
  return ops;
}

/**
 * The ops of a remove or an enable switch.
 * @param change - the change.
 */
export function clientServerChangeOps(change: ClientServerChange): ClientPathOp[] {
  return change.kind === 'remove'
    ? [{ op: 'unset', path: ['servers', change.name] }]
    : [{ op: 'set', path: ['servers', change.name, 'enabled'], value: change.enabled }];
}
