/**
 * The slice of the DSH Cordis context the adapter uses, typed structurally so
 * tests can pass a small fake. Field names follow DSH 0.2.2-rc.5:
 * `ctx.tools.register`, `ctx.skills.registerProvider`,
 * `ctx.mcpResources.register`, `ctx.systemPrompt.section`,
 * `ctx.userQuestions.ask`, `ctx.mcpManager.list`. @module
 */

export interface HostLogger {
  debug?(message: string): void;
  info(message: string): void;
  warn(message: unknown): void;
  error(message: unknown): void;
}

export interface HostContext {
  readonly tools: { register(definition: unknown): () => void };
  readonly logger: HostLogger;
  on(event: string, listener: (...args: any[]) => unknown): unknown;
  effect(execute: () => () => unknown, label?: string): unknown;
  get(name: string): any;
  inject(deps: string[], callback: (inner: any) => void): unknown;
  emit(event: string, ...args: unknown[]): unknown;
  provide(name: string, value: unknown): unknown;
}

/** `ctx.userQuestions` (dsh-user-questions). */
export interface UserQuestions {
  ask(request: { questions: unknown[]; agent?: unknown; signal?: AbortSignal }): Promise<{ answers: { id: string; selected: string[]; custom?: string }[] }>;
}

/** What the adapter reads from `ctx.mcpManager` (dsh-mcp-manager). */
export interface McpManagerLike {
  list(): { name: string; configured: boolean; status: { state: string } }[];
  config?: { servers?: { get(): Record<string, { transport?: string; url?: string; command?: string; args?: string[]; enabled?: boolean }> } };
}

/** dsh-skill candidate and definition fields the registry validates. */
export interface SkillCandidateLike {
  name: string;
  description: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  source: string;
  provider: string;
  rank: number;
  locator: unknown;
  resourceBase?: { kind: 'opaque'; description: string };
}

export interface SkillDefinitionLike {
  name: string;
  description: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  source: string;
  provider: string;
  content: string;
  resourceBase?: { kind: 'opaque'; description: string };
}

export interface SkillProviderControlLike {
  readonly signal: AbortSignal;
  invalidate(): void;
}
