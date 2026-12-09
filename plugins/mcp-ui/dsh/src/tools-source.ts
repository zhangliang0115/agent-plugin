/**
 * Reads the host for the stream: server views from the MCP manager and from the mcp-client plugin,
 * tool definitions from the tool registry, and the events that mean "the list changed". Any of the
 * services may be missing (a profile without the manager or without mcp-client), in which case that
 * part of the stream is empty instead of failing. mcp-client is looked up on every read: Cordis
 * 4.1.0 has no optional inject (ADR 0006). @module
 */
import { CLIENT_SERVER_STATES, MCP_CLIENT_SERVICE, MCP_CLIENT_STATUS_EVENT } from '@zhangliang0115/mcp-client-core/entry';
import type { ClientProbeResult, ClientServerView, McpClientService } from '@zhangliang0115/mcp-client-core/entry';
import type { ServerViewLike, ToolDefinitionLike } from '@zhangliang0115/mcp-ui-core';
import type { ToolsSource } from './tools-watch.ts';

/** The part of the Cordis context this file uses. */
export interface HostLike {
  get(name: string): unknown;
  on(event: string, handler: () => void): () => void;
}

/** Manager event after any server status change. */
export const STATUS_EVENT = 'mcp-manager/status';
/** Tool registry event after tools are added or removed. */
export const TOOLS_EVENT = 'tools/change';

interface ManagerLike { list(): readonly ServerViewLike[] }
interface RegistryLike { definitions(): readonly ToolDefinitionLike[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Check one view from mcp-client; the service is another plugin, so its output is not trusted blindly. */
function isClientView(value: unknown): value is ClientServerView {
  return isRecord(value)
    && typeof value.name === 'string'
    && typeof value.enabled === 'boolean'
    && typeof value.state === 'string' && (CLIENT_SERVER_STATES as readonly string[]).includes(value.state)
    && Array.isArray(value.tools) && value.tools.every(tool => typeof tool === 'string');
}

/** The mcp-client service when it is loaded and has the expected methods. */
export function findClientService(host: HostLike): McpClientService | undefined {
  try {
    const found = host.get(MCP_CLIENT_SERVICE);
    return isRecord(found) && typeof found.list === 'function' && typeof found.restart === 'function' && typeof found.probe === 'function'
      ? found as unknown as McpClientService
      : undefined;
  } catch {
    return undefined;
  }
}

/** Result of a restart forwarded to mcp-client. */
export type ClientActionResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

const NO_CLIENT = 'mcp-client 插件没有加载（未安装、已停用或版本低于 0.3.0）';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param host - the Cordis context.
 */
export function createToolsSource(host: HostLike): ToolsSource {
  return {
    list(): readonly ServerViewLike[] {
      const manager = host.get('mcpManager') as ManagerLike | undefined;
      if (manager === undefined) return [];
      try {
        return manager.list();
      } catch {
        return [];
      }
    },
    definitions(): readonly ToolDefinitionLike[] {
      const registry = host.get('tools') as RegistryLike | undefined;
      if (registry === undefined) return [];
      try {
        return registry.definitions();
      } catch {
        return [];
      }
    },
    clientViews(): readonly ClientServerView[] {
      const client = findClientService(host);
      if (client === undefined) return [];
      try {
        const views: unknown = client.list();
        return Array.isArray(views) && views.every(isClientView) ? views : [];
      } catch {
        return [];
      }
    },
    async restartClient(name: string): Promise<ClientActionResult> {
      const client = findClientService(host);
      if (client === undefined) return { ok: false, message: NO_CLIENT };
      try {
        await client.restart(name);
        return { ok: true };
      } catch (error) {
        return { ok: false, message: messageOf(error) };
      }
    },
    async probeClient(name: string): Promise<ClientProbeResult> {
      const client = findClientService(host);
      if (client === undefined) return { ok: false, message: NO_CLIENT };
      try {
        return await client.probe(name);
      } catch (error) {
        return { ok: false, message: messageOf(error) };
      }
    },
    onChange(listener: () => void): () => void {
      const offStatus = host.on(STATUS_EVENT, listener);
      const offTools = host.on(TOOLS_EVENT, listener);
      const offClient = host.on(MCP_CLIENT_STATUS_EVENT, listener);
      return () => {
        offStatus();
        offTools();
        offClient();
      };
    },
  };
}
