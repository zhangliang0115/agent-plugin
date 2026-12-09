/**
 * Minimal stand-in for the Cordis context the adapter uses: tools registry,
 * event listeners, effects, optional services through `get` and `inject`.
 * Services are plain objects that record what was registered. @module
 */

export interface Registered {
  readonly def: any;
  disposed: boolean;
}

export class FakeHost {
  readonly registered: Registered[] = [];
  readonly listeners = new Map<string, ((...args: any[]) => unknown)[]>();
  readonly effects: (() => unknown)[] = [];
  readonly logs: { level: string; message: string }[] = [];
  readonly services: Record<string, any> = {};
  readonly providers: any[] = [];
  readonly skillControl = { invalidations: 0, signal: new AbortController().signal, invalidate: () => { this.skillControl.invalidations += 1; } };
  readonly resourceServers = new Map<string, any>();
  readonly sections: any[] = [];
  readonly questions: any[] = [];
  answer: ((request: any) => Promise<any>) | undefined;

  readonly logger = {
    debug: (m: string) => this.logs.push({ level: 'debug', message: String(m) }),
    info: (m: string) => this.logs.push({ level: 'info', message: String(m) }),
    warn: (m: unknown) => this.logs.push({ level: 'warn', message: String(m) }),
    error: (m: unknown) => this.logs.push({ level: 'error', message: String(m) }),
  };

  readonly tools = {
    register: (def: any) => {
      if (this.registered.some((r) => !r.disposed && r.def.name === def.name)) throw new Error(`tool "${def.name}" is already registered`);
      const entry: Registered = { def, disposed: false };
      this.registered.push(entry);
      return () => { entry.disposed = true; };
    },
  };

  constructor() {
    this.services.skills = {
      registerProvider: (create: (control: any) => any) => {
        const provider = create(this.skillControl);
        this.providers.push(provider);
        return () => undefined;
      },
    };
    this.services.mcpResources = {
      register: (server: string, provider: any) => {
        if (this.resourceServers.has(server)) throw new Error(`MCP resource server "${server}" is already registered in this scope`);
        this.resourceServers.set(server, provider);
        return () => { this.resourceServers.delete(server); };
      },
    };
    this.services.systemPrompt = {
      getSectionOrder: () => 500,
      section: (s: any) => { this.sections.push(s); return () => undefined; },
    };
    this.services.userQuestions = {
      ask: async (request: any) => {
        this.questions.push(request);
        if (this.answer === undefined) throw Object.assign(new Error('no user-questions answerer accepted the request'), { code: 'NO_PROVIDER' });
        return this.answer(request);
      },
    };
  }

  live(): string[] {
    return this.registered.filter((r) => !r.disposed).map((r) => r.def.name).sort();
  }

  on(event: string, listener: (...args: any[]) => unknown): () => void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return () => undefined;
  }

  readonly emitted: string[] = [];

  emit(event: string, ...args: unknown[]): void {
    this.emitted.push(event);
    for (const l of this.listeners.get(event) ?? []) void l(...args);
  }

  effect(execute: () => () => unknown): () => unknown {
    const dispose = execute();
    this.effects.push(dispose);
    return dispose;
  }

  get(name: string): any {
    return this.services[name];
  }

  /** Cordis `ctx.provide(name, value)`: the service becomes visible to `get`. */
  provide(name: string, value: unknown): void {
    this.services[name] = value;
  }

  /** How many times `event` was emitted. */
  count(event: string): number {
    return this.emitted.filter((e) => e === event).length;
  }

  inject(deps: string[], callback: (inner: any) => void): void {
    if (deps.every((d) => this.services[d] !== undefined)) callback({ ...this.services });
  }

  async dispose(): Promise<void> {
    for (const d of this.effects.splice(0).reverse()) await d();
  }
}
