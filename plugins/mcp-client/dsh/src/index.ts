/**
 * DSH plugin entry: an MCP 2026-07-28 client that runs alongside DSH's
 * built-in `dsh-mcp-client`. Servers are configured under this row's
 * `servers`; a server that `mcp-manager` already runs is skipped. @module
 */
import { MCP_CLIENT_SERVICE } from '@zhangliang0115/mcp-client-core';
import type { McpClientService } from '@zhangliang0115/mcp-client-core';
import { Config } from './config.ts';
import type { PluginConfig } from './config.ts';
import type { HostContext } from './host.ts';
import { McpClientRuntime } from './runtime.ts';

export { Config };

export const name = 'mcp-client';

export const inject = ['tools'];

/** Upper bound on how long activation waits for the first connections. */
const STARTUP_BUDGET_MS = 30_000;

/**
 * Provide the `mcpClient` service, then start the runtime; activation waits
 * for the first connection attempts (at most 30 s) so tools are registered
 * before the first model step.
 * Kept `async`: Cordis treats a plain function with a prototype as a constructor.
 */
export async function apply(ctx: HostContext, config: PluginConfig): Promise<void> {
  const runtime = new McpClientRuntime(ctx, {
    readEntries: () => config.servers.get() ?? {},
    listen: config.listen,
    skills: config.skills,
  });
  ctx.effect(() => () => runtime.dispose(), 'mcp-client.runtime');
  // Provided before the first connections finish, so the settings page can show them connecting.
  const service: McpClientService = {
    list: () => runtime.list(),
    restart: (server) => runtime.restart(server),
    probe: (server, signal) => runtime.probe(server, signal),
  };
  ctx.provide(MCP_CLIENT_SERVICE, service);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    runtime.start(),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, STARTUP_BUDGET_MS); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
}
