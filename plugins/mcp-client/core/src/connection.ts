/**
 * One connection to one MCP server over the official TypeScript SDK
 * (`@modelcontextprotocol/client` 2.5.0), pinned to protocol revision
 * 2026-07-28. It declares form elicitation and the tasks extension, drives
 * task polling and multi round-trip requests itself, and opens
 * `subscriptions/listen` for the list changes the server advertises.
 * Roots, sampling and logging are deprecated in 2026-07-28 and are not
 * declared. @module
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ClientExtension, McpSubscription, OAuthClientProvider, Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import type { Skill, SkillFile } from '@modelcontextprotocol/client/ext/skills';
import { Redactor, createAuthProvider } from './auth.ts';
import type { SecretResolver } from './auth.ts';
import type { ElicitRequestParams, ElicitResult } from './elicitation.ts';
import type { ServerEntry } from './server-entry.ts';

export const TASKS_EXTENSION_ID = 'io.modelcontextprotocol/tasks';
export const SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';

/** Upper bound on a server-suggested poll interval, so a bad hint cannot stall a call. */
const MAX_POLL_INTERVAL_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const CANCEL_TIMEOUT_MS = 5_000;

/** Minimal logger; the SDK's default is `console`, which a host may reserve. */
export interface Logger {
  debug?(message: string): void;
  info?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Content and metadata of a completed `tools/call`. */
export interface ToolCallResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** Progress observable while a tool call runs. */
export type ToolEvent =
  | { kind: 'task-created'; taskId: string; status: string }
  | { kind: 'task-status'; taskId: string; status: string; statusMessage?: string }
  | { kind: 'input-requested'; key: string };

export interface CallOptions {
  /** Cancels the call; a running task gets `tasks/cancel`. */
  signal: AbortSignal;
  onEvent?: (event: ToolEvent) => void;
  /** Answers elicitations of this call; overrides the connection-wide `elicit`. */
  elicit?: (params: ElicitRequestParams, signal: AbortSignal) => Promise<ElicitResult>;
}

/** Bound on `input_required` rounds for one call, so a server cannot loop forever. */
const MAX_INPUT_ROUNDS = 8;

/** A tool definition as listed, with the list's cache hints. */
export interface ListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: unknown;
  annotations?: Record<string, unknown>;
  execution?: { taskSupport?: string };
  _meta?: Record<string, unknown>;
}

export interface ToolList {
  tools: ListedTool[];
  ttlMs?: number;
  cacheScope?: 'public' | 'private';
}

/** What `subscriptions/listen` asks for. */
export interface ListenFilter {
  toolsListChanged?: boolean;
  promptsListChanged?: boolean;
  resourcesListChanged?: boolean;
  resourceSubscriptions?: string[];
}

export interface ConnectionOptions {
  /** Host-assigned server label (the settings key). */
  name: string;
  entry: ServerEntry;
  clientInfo: { name: string; version: string };
  logger?: Logger;
  /** Environment for a stdio child; the host decides what to pass through. */
  baseEnv?: Record<string, string>;
  /** Answer one form elicitation; absent means every elicitation is cancelled. */
  elicit?: (params: ElicitRequestParams, signal: AbortSignal) => Promise<ElicitResult>;
  onToolsChanged?: () => void;
  onPromptsChanged?: () => void;
  onResourcesChanged?: () => void;
  onResourceUpdated?: (uri: string) => void;
  /** The transport closed after a successful connect. */
  onClosed?: (error?: Error) => void;
  onEvent?: (event: ToolEvent) => void;
  /**
   * Looks up the credential references of `entry.auth` at connect time.
   * Unused without `auth`.
   */
  resolveSecret?: SecretResolver;
  /** Test seam: build the transport. */
  transport?: () => Transport;
}

/** A schema that accepts any result unchanged; the raw request path needs one. */
const passthrough = {
  '~standard': { version: 1 as const, vendor: 'mcp-client', validate: (value: unknown) => ({ value }) },
};

/** The client half of the tasks extension: declare it, and accept `resultType: "task"` on `tools/call`. */
const tasksExtension: ClientExtension = {
  id: TASKS_EXTENSION_ID,
  setup(ctx) {
    ctx.acceptResultType('tools/call', 'task');
  },
};

interface TaskState {
  taskId: string;
  status: string;
  statusMessage?: string;
  pollIntervalMs?: number;
  inputRequests?: Record<string, { method: string; params?: unknown }>;
  result?: ToolCallResult;
  error?: { code?: number; message?: string; data?: unknown };
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

export class McpConnection {
  readonly name: string;
  private readonly options: ConnectionOptions;
  private client: Client | undefined;
  private skills: SkillsClient | undefined;
  private subscription: McpSubscription | undefined;
  private listening = false;
  private closed = false;
  private filter: ListenFilter | undefined;
  /** Secrets this connection resolved or was issued; empty without `auth`. */
  private readonly redactor = new Redactor();
  /** `options.logger` with every known secret redacted. */
  private readonly logger: Logger | undefined;

  constructor(options: ConnectionOptions) {
    this.name = options.name;
    this.options = options;
    this.logger = options.logger === undefined ? undefined : redactingLogger(options.logger, this.redactor);
  }

  /** Run `work`, redacting every known secret from a thrown error. */
  private async guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw this.redactor.redactError(error);
    }
  }

  /** Negotiated protocol revision; `undefined` before connect. */
  get protocolVersion(): string | undefined {
    return this.client?.getNegotiatedProtocolVersion();
  }

  get era(): 'modern' | 'legacy' | undefined {
    return this.client?.getProtocolEra();
  }

  get serverInfo(): { name: string; version: string } | undefined {
    return this.client?.getServerVersion();
  }

  get capabilities(): Record<string, any> | undefined {
    return this.client?.getServerCapabilities() as Record<string, any> | undefined;
  }

  get instructions(): string | undefined {
    return this.client?.getInstructions();
  }

  get supportsSkills(): boolean {
    return this.skills?.supported === true;
  }

  /** The filter the server agreed to on the current `subscriptions/listen`. */
  get subscriptionFilter(): ListenFilter | undefined {
    return this.subscription?.honoredFilter as ListenFilter | undefined;
  }

  /** Connect with `server/discover`; fails if the server does not offer the pinned revision. */
  connect(): Promise<void> {
    return this.guard(() => this.connectNow());
  }

  private async connectNow(): Promise<void> {
    const { entry } = this.options;
    const logger = this.logger;
    const sink = sdkLogger(logger ?? { warn: () => undefined, error: () => undefined });
    // Resolve credentials before any request, so a missing one fails without touching the network.
    const authProvider = entry.auth === undefined
      ? undefined
      : await createAuthProvider(this.name, entry.auth, this.options.resolveSecret, this.redactor, sink);
    const client = new Client(this.options.clientInfo, {
      capabilities: { elicitation: { form: {} } },
      versionNegotiation: { mode: { pin: entry.protocolVersion } },
      extensions: [tasksExtension],
      ...(logger === undefined ? {} : { logger: sink }),
    });
    client.setRequestHandler('elicitation/create', async (request, ctx) => {
      const params = request.params as unknown as ElicitRequestParams & { mode?: string };
      return this.answerElicitation(params, (ctx as { mcpReq?: { signal?: AbortSignal } }).mcpReq?.signal);
    });
    client.setNotificationHandler('notifications/tools/list_changed', () => this.options.onToolsChanged?.());
    client.setNotificationHandler('notifications/prompts/list_changed', () => this.options.onPromptsChanged?.());
    client.setNotificationHandler('notifications/resources/list_changed', () => this.options.onResourcesChanged?.());
    client.setNotificationHandler('notifications/resources/updated', (n) => this.options.onResourceUpdated?.(String((n.params as { uri?: unknown }).uri)));
    let connected = false;
    client.onclose = () => {
      if (connected && !this.closed) this.options.onClosed?.();
    };
    this.client = client;
    await client.connect(this.options.transport?.() ?? this.createTransport(authProvider), { timeout: entry.toolCallTimeoutMs });
    connected = true;
    this.skills = new SkillsClient(client, { skipInvalid: true });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.listening = false;
    const sub = this.subscription;
    this.subscription = undefined;
    await sub?.close().catch(() => undefined);
    await this.client?.close().catch(() => undefined);
  }

  /** `tools/list`, served from the SDK response cache while `ttlMs` is fresh. */
  listTools(options: { refresh?: boolean; signal?: AbortSignal } = {}): Promise<ToolList> {
    return this.guard(() => this.listToolsNow(options));
  }

  private async listToolsNow(options: { refresh?: boolean; signal?: AbortSignal }): Promise<ToolList> {
    const client = this.requireClient();
    if (this.capabilities?.tools === undefined) return { tools: [] };
    const result = await client.listTools(undefined, {
      cacheMode: options.refresh === true ? 'refresh' : 'use',
      timeout: this.options.entry.toolCallTimeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return result as unknown as ToolList;
  }

  /**
   * Call a tool. A complete result returns directly; `input_required` is
   * fulfilled through `elicit` and retried by the SDK; a task handle is
   * polled with `tasks/get` until it ends. The per-request timeout applies to
   * each request, not to the task as a whole.
   */
  callTool(name: string, args: Record<string, unknown>, options: CallOptions): Promise<ToolCallResult> {
    return this.guard(() => this.callToolNow(name, args, options));
  }

  private async callToolNow(name: string, args: Record<string, unknown>, options: CallOptions): Promise<ToolCallResult> {
    const client = this.requireClient();
    const timeout = this.options.entry.toolCallTimeoutMs;
    let params: Record<string, unknown> = { name, arguments: args };
    for (let round = 0; ; round += 1) {
      const result = await client.request(
        { method: 'tools/call', params },
        passthrough,
        { signal: options.signal, timeout, resetTimeoutOnProgress: true, allowInputRequired: true },
      ) as Record<string, any>;
      if (result.resultType === 'task') return this.driveTask(result as unknown as TaskState, options);
      if (result.resultType !== 'input_required') return stripResultType(result);
      if (round >= MAX_INPUT_ROUNDS) throw new Error(`mcp-client(${this.name}): ${name} still asks for input after ${MAX_INPUT_ROUNDS} rounds`);
      // MRTR: answer every input request, then retry on a fresh request id with requestState echoed verbatim.
      const inputResponses: Record<string, unknown> = {};
      for (const [key, request] of Object.entries((result.inputRequests ?? {}) as Record<string, { method: string; params?: unknown }>)) {
        this.emit(options, { kind: 'input-requested', key });
        inputResponses[key] = await this.answerInput(request, options);
      }
      params = { name, arguments: args, inputResponses, ...(typeof result.requestState === 'string' ? { requestState: result.requestState } : {}) };
    }
  }

  private emit(options: CallOptions, event: ToolEvent): void {
    options.onEvent?.(event);
    this.options.onEvent?.(event);
  }

  private answerInput(request: { method: string; params?: unknown }, options: CallOptions): Promise<ElicitResult> {
    // Only elicitation is declared; anything else a server sends is answered with cancel.
    if (request.method !== 'elicitation/create') return Promise.resolve({ action: 'cancel' });
    return this.answerElicitation(request.params as ElicitRequestParams & { mode?: string }, options.signal, options.elicit);
  }

  /** Open `subscriptions/listen` for the list changes the server advertises; re-open after an unexpected drop. */
  startListening(options: { retryDelayMs?: number; resourceSubscriptions?: string[] } = {}): Promise<void> {
    return this.guard(() => this.startListeningNow(options));
  }

  private async startListeningNow(options: { retryDelayMs?: number; resourceSubscriptions?: string[] }): Promise<void> {
    const caps = this.capabilities ?? {};
    const filter: ListenFilter = {};
    if (caps.tools?.listChanged === true) filter.toolsListChanged = true;
    if (caps.prompts?.listChanged === true) filter.promptsListChanged = true;
    if (caps.resources?.listChanged === true) filter.resourcesListChanged = true;
    if (caps.resources?.subscribe === true && options.resourceSubscriptions !== undefined && options.resourceSubscriptions.length > 0) {
      filter.resourceSubscriptions = options.resourceSubscriptions;
    }
    if (Object.keys(filter).length === 0 || this.era !== 'modern') return;
    this.filter = filter;
    this.listening = true;
    await this.listenOnce(options.retryDelayMs ?? 2_000);
  }

  private async listenOnce(retryDelayMs: number): Promise<void> {
    const client = this.requireClient();
    const sub = await client.listen(this.filter as never, { timeout: this.options.entry.toolCallTimeoutMs });
    this.subscription = sub;
    void sub.closed.then(async (reason) => {
      if (reason !== 'remote' || !this.listening || this.closed) return;
      this.logger?.warn(`mcp-client(${this.name}): subscriptions/listen dropped; re-listening`);
      // A dropped stream may have missed notifications: treat every subscribed list as changed.
      if (this.filter?.toolsListChanged) this.options.onToolsChanged?.();
      if (this.filter?.resourcesListChanged) this.options.onResourcesChanged?.();
      if (this.filter?.promptsListChanged) this.options.onPromptsChanged?.();
      for (let attempt = 0; this.listening && !this.closed; attempt += 1) {
        await delay(Math.min(retryDelayMs * 2 ** attempt, 60_000));
        if (!this.listening || this.closed) return;
        try {
          await this.listenOnce(retryDelayMs);
          return;
        } catch (error) {
          this.logger?.warn(`mcp-client(${this.name}): re-listen failed: ${describe(error)}`);
        }
      }
    });
  }

  listSkills(options: { signal?: AbortSignal } = {}): Promise<Skill[]> {
    return this.guard(() => this.listSkillsNow(options));
  }

  private async listSkillsNow(options: { signal?: AbortSignal }): Promise<Skill[]> {
    const skills = this.skills;
    if (skills === undefined || !skills.supported) return [];
    const listing = await skills.list(undefined, options.signal === undefined ? {} : { signal: options.signal });
    for (const bad of listing.invalid) this.logger?.warn(`mcp-client(${this.name}): skipped invalid skill entry ${bad.uri ?? `#${bad.index}`}: ${bad.reason}`);
    this.lastSkillsTtlMs = listing.ttlMs;
    return listing.skills;
  }

  /** `ttlMs` of the last `skills/list`, for the host's catalog freshness. */
  lastSkillsTtlMs: number | undefined;

  /** Read and verify one skill file (default: its `SKILL.md`). */
  async readSkill(skill: Skill, ref?: string, options: { signal?: AbortSignal } = {}): Promise<SkillFile> {
    const skills = this.skills;
    if (skills === undefined) throw new Error(`mcp-client(${this.name}): not connected`);
    return this.guard(() => skills.read(skill, ref, options.signal === undefined ? {} : { signal: options.signal }));
  }

  async getSkill(uri: string): Promise<Skill> {
    const skills = this.skills;
    if (skills === undefined) throw new Error(`mcp-client(${this.name}): not connected`);
    return this.guard(async () => (await skills.get(uri)).skill);
  }

  async listResources(cursor?: string, signal?: AbortSignal): Promise<unknown> {
    if (this.capabilities?.resources === undefined) return { resources: [] };
    return this.guard(() => this.requireClient().listResources(cursor === undefined ? undefined : { cursor }, this.requestOptions(signal)));
  }

  async listResourceTemplates(cursor?: string, signal?: AbortSignal): Promise<unknown> {
    if (this.capabilities?.resources === undefined) return { resourceTemplates: [] };
    return this.guard(() => this.requireClient().listResourceTemplates(cursor === undefined ? undefined : { cursor }, this.requestOptions(signal)));
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<unknown> {
    return this.guard(() => this.requireClient().readResource({ uri }, this.requestOptions(signal)));
  }

  /** `prompts/list`. Not exposed to the model by the DSH adapter. */
  async listPrompts(signal?: AbortSignal): Promise<{ name: string; title?: string; description?: string; arguments?: unknown[] }[]> {
    if (this.capabilities?.prompts === undefined) return [];
    return this.guard(async () => (await this.requireClient().listPrompts(undefined, this.requestOptions(signal))).prompts);
  }

  /** `prompts/get`; `input_required` is fulfilled the same way as for tools. */
  async getPrompt(name: string, args: Record<string, string> = {}, signal?: AbortSignal): Promise<{ description?: string; messages: { role: string; content: unknown }[] }> {
    return this.guard(() => this.requireClient().getPrompt({ name, arguments: args }, this.requestOptions(signal)));
  }

  /** `completion/complete`. Not exposed to the model by the DSH adapter. */
  async complete(params: { ref: { type: 'ref/prompt'; name: string } | { type: 'ref/resource'; uri: string }; argument: { name: string; value: string }; context?: { arguments?: Record<string, string> } }, signal?: AbortSignal): Promise<{ completion: { values: string[]; total?: number; hasMore?: boolean } }> {
    return this.guard(() => this.requireClient().complete(params, this.requestOptions(signal)));
  }

  private requestOptions(signal?: AbortSignal): { timeout: number; signal?: AbortSignal } {
    return { timeout: this.options.entry.toolCallTimeoutMs, ...(signal === undefined ? {} : { signal }) };
  }

  private async driveTask(seed: TaskState, options: CallOptions): Promise<ToolCallResult> {
    const client = this.requireClient();
    const taskId = seed.taskId;
    const emit = (event: ToolEvent): void => this.emit(options, event);
    emit({ kind: 'task-created', taskId, status: seed.status });
    const handled = new Set<string>();
    let task = seed;
    try {
      for (;;) {
        options.signal.throwIfAborted();
        if (task.status === 'completed') return stripResultType(task.result ?? { content: [] });
        if (task.status === 'failed') {
          const message = task.error?.message ?? task.statusMessage ?? 'task failed';
          throw Object.assign(new Error(`MCP task ${taskId} failed: ${message}`), { code: task.error?.code, data: task.error?.data });
        }
        if (task.status === 'cancelled') throw new Error(`MCP task ${taskId} was cancelled${task.statusMessage ? `: ${task.statusMessage}` : ''}`);
        if (task.status === 'input_required' && task.inputRequests !== undefined) {
          const responses: Record<string, unknown> = {};
          for (const [key, request] of Object.entries(task.inputRequests)) {
            if (handled.has(key)) continue;
            handled.add(key);
            emit({ kind: 'input-requested', key });
            responses[key] = await this.answerInput(request, options);
          }
          if (Object.keys(responses).length > 0) {
            await client.request({ method: 'tasks/update', params: { taskId, inputResponses: responses } }, passthrough, this.requestOptions(options.signal));
          }
        }
        await delay(Math.min(Math.max(task.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, 10), MAX_POLL_INTERVAL_MS), options.signal);
        const next = await client.request({ method: 'tasks/get', params: { taskId } }, passthrough, this.requestOptions(options.signal)) as unknown as TaskState;
        if (next.status !== task.status) emit({ kind: 'task-status', taskId, status: next.status, ...(next.statusMessage === undefined ? {} : { statusMessage: next.statusMessage }) });
        task = next;
      }
    } catch (error) {
      if (options.signal.aborted && !TERMINAL.has(task.status)) {
        void client.request({ method: 'tasks/cancel', params: { taskId } }, passthrough, { timeout: CANCEL_TIMEOUT_MS })
          .catch((e: unknown) => this.logger?.warn(`mcp-client(${this.name}): tasks/cancel ${taskId} failed: ${describe(e)}`));
      }
      throw error;
    }
  }

  private async answerElicitation(params: ElicitRequestParams & { mode?: string }, signal?: AbortSignal, override?: CallOptions['elicit']): Promise<ElicitResult> {
    if (params.mode !== undefined && params.mode !== 'form') return { action: 'cancel' };
    const elicit = override ?? this.options.elicit;
    if (elicit === undefined) return { action: 'cancel' };
    try {
      return await elicit(params, signal ?? new AbortController().signal);
    } catch (error) {
      this.logger?.warn(`mcp-client(${this.name}): elicitation not answered: ${describe(error)}`);
      return { action: 'cancel' };
    }
  }

  private createTransport(authProvider: OAuthClientProvider | undefined): Transport {
    const { entry } = this.options;
    if (entry.transport === 'stdio') {
      return new StdioClientTransport({
        command: entry.command,
        args: [...entry.args],
        env: { ...(this.options.baseEnv ?? {}), ...entry.env },
        ...(entry.cwd === '' ? {} : { cwd: entry.cwd }),
        stderr: 'ignore',
      });
    }
    return new StreamableHTTPClientTransport(new URL(entry.url), {
      requestInit: { headers: { ...entry.headers } },
      ...(authProvider === undefined ? {} : { authProvider }),
    });
  }

  private requireClient(): Client {
    if (this.client === undefined || this.closed) throw new Error(`mcp-client(${this.name}): not connected`);
    return this.client;
  }
}

function stripResultType(result: Record<string, any>): ToolCallResult {
  const { resultType: _ignored, ...rest } = result;
  return rest as ToolCallResult;
}

/** Wrap a logger so every line has the connection's known secrets redacted. */
function redactingLogger(logger: Logger, redactor: Redactor): Logger {
  return {
    debug: (m) => logger.debug?.(redactor.redact(m)),
    info: (m) => logger.info?.(redactor.redact(m)),
    warn: (m) => logger.warn(redactor.redact(m)),
    error: (m) => logger.error(redactor.redact(m)),
  };
}

function sdkLogger(logger: Logger): { debug: (...a: unknown[]) => void; info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void } {
  const line = (args: unknown[]): string => args.map((a) => (typeof a === 'string' ? a : describe(a))).join(' ');
  return {
    debug: (...a) => logger.debug?.(line(a)),
    info: (...a) => logger.info?.(line(a)),
    warn: (...a) => logger.warn(line(a)),
    error: (...a) => logger.error(line(a)),
  };
}

export function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
