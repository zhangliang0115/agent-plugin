/**
 * Joins the manager's server views with the registered tool definitions, so one
 * list says which tools each server offers. Tools are matched to servers by the
 * `mcp__<server>__` prefix of the server names the manager reports. @module
 */
import type { ClientServerView } from '@zhangliang0115/mcp-client-core/entry';
import type { ServerViewLike, StatusLike } from './server-view.ts';
import { mcpToolName } from './tool-name.ts';

/** Most tools shown for one server. Extra tools are dropped and the server is marked truncated. */
export const MAX_TOOLS_PER_SERVER = 500;
/** Longest description shown, in characters, including the trailing ellipsis. */
export const MAX_DESCRIPTION_LENGTH = 600;

const ELLIPSIS = '…';

/** A registered tool, as the host's tool registry lists it. */
export interface ToolDefinitionLike {
  readonly name: string;
  readonly description?: string;
}

/** One tool of a server, ready to show. */
export interface ServerToolView {
  /** Model-facing name, `mcp__<server>__<tool>`. */
  readonly name: string;
  /** Name the server advertises. */
  readonly rawName: string;
  readonly description: string;
  readonly descriptionTruncated: boolean;
}

/** Which client runs a server: DSH's own (`mcp-manager`) or the mcp-client plugin. */
export type ServerSource = 'mcp-manager' | 'mcp-client';

/** What only an mcp-client server reports. */
export interface ClientDetail {
  readonly transport: 'stdio' | 'streamable-http' | undefined;
  readonly enabled: boolean;
  readonly protocolVersion?: string;
  readonly skillCount?: number;
  readonly conflict?: { readonly server: string; readonly kind: 'name' | 'endpoint' };
}

/** One server with its tools. */
export interface ServerToolsView {
  readonly source: ServerSource;
  readonly name: string;
  readonly configured: boolean;
  readonly status: StatusLike;
  readonly tools: readonly ServerToolView[];
  /** True when the server has more tools than `MAX_TOOLS_PER_SERVER`. */
  readonly truncated: boolean;
  /** Present on mcp-client servers. */
  readonly client?: ClientDetail;
}

interface OwnedDefinition {
  readonly definition: ToolDefinitionLike;
  readonly rawName: string;
}

/**
 * Cap a description to `MAX_DESCRIPTION_LENGTH`, ending a cut text with an ellipsis.
 * @param text - the description as the tool registry holds it.
 */
export function capDescription(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= MAX_DESCRIPTION_LENGTH) return { text, truncated: false };
  return { text: text.slice(0, MAX_DESCRIPTION_LENGTH - ELLIPSIS.length) + ELLIPSIS, truncated: true };
}

/**
 * Copy the status fields the page reads. Fields the manager did not report stay absent.
 * @param status - the manager's status, which may carry more fields.
 */
function pickStatus(status: StatusLike): StatusLike {
  const picked: Record<string, string | number> = { state: status.state };
  if (status.toolCount !== undefined) picked.toolCount = status.toolCount;
  if (status.attempt !== undefined) picked.attempt = status.attempt;
  if (status.reason !== undefined) picked.reason = status.reason;
  if (status.lastError !== undefined) picked.lastError = status.lastError;
  return picked as unknown as StatusLike;
}

/**
 * The server whose prefix is the longest one that the tool name starts with.
 * Longest wins, so `mcp__a___x` belongs to server `a_` rather than server `a`.
 * @param name - full tool name.
 * @param serverNames - server names the manager reports.
 */
function ownerOf(name: string, serverNames: readonly string[]): string | undefined {
  let owner: string | undefined;
  let ownerPrefixLength = 0;
  for (const server of serverNames) {
    const prefix = mcpToolName(server, '');
    if (name.length > prefix.length && name.startsWith(prefix) && prefix.length > ownerPrefixLength) {
      owner = server;
      ownerPrefixLength = prefix.length;
    }
  }
  return owner;
}

/**
 * Group the definitions under the server that owns each one.
 * @param views - the manager's server views.
 * @param definitions - registered tools; names outside every known server are dropped.
 */
function groupByServer(
  views: readonly ServerViewLike[],
  definitions: readonly ToolDefinitionLike[],
  claimed: ReadonlySet<string> = new Set(),
): Map<string, OwnedDefinition[]> {
  const serverNames = views.map(view => view.name);
  const groups = new Map<string, OwnedDefinition[]>(serverNames.map(name => [name, []]));
  for (const definition of definitions) {
    if (claimed.has(definition.name)) continue;
    const owner = ownerOf(definition.name, serverNames);
    if (owner === undefined) continue;
    const prefix = mcpToolName(owner, '');
    groups.get(owner)?.push({ definition, rawName: definition.name.slice(prefix.length) });
  }
  return groups;
}

function toServerTool(owned: OwnedDefinition): ServerToolView {
  const description = capDescription(owned.definition.description ?? '');
  return {
    name: owned.definition.name,
    rawName: owned.rawName,
    description: description.text,
    descriptionTruncated: description.truncated,
  };
}

/**
 * One list of servers with their tools, in the order the manager reports them.
 * @param views - the manager's server views.
 * @param definitions - the tools the host registry lists.
 */
export function joinServerTools(
  views: readonly ServerViewLike[],
  definitions: readonly ToolDefinitionLike[],
): ServerToolsView[] {
  const groups = groupByServer(views, definitions);
  return views.map((view) => {
    const owned = groups.get(view.name) ?? [];
    return {
      source: 'mcp-manager' as const,
      name: view.name,
      configured: view.configured,
      status: pickStatus(view.status),
      tools: owned.slice(0, MAX_TOOLS_PER_SERVER).map(toServerTool),
      truncated: owned.length > MAX_TOOLS_PER_SERVER,
    };
  });
}

/**
 * Status fields of an mcp-client view, in the shape the page labels read.
 * @param view - the client's view.
 */
function clientStatus(view: ClientServerView): StatusLike {
  const picked: Record<string, string | number> = { state: view.state };
  if (view.state === 'connected') picked.toolCount = view.tools.length;
  if (view.attempt !== undefined) picked.attempt = view.attempt;
  if (view.reason !== undefined) picked.reason = view.reason;
  if (view.lastError !== undefined) picked.lastError = view.lastError;
  return picked as unknown as StatusLike;
}

/**
 * Both kinds of servers in one list: mcp-manager servers in its order, then
 * mcp-client servers. An mcp-client server owns exactly the tool names it
 * reports, so a disabled mcp-manager entry of the same name gets none of them;
 * mcp-manager servers own the remaining names by prefix.
 * @param managerViews - mcp-manager's server views.
 * @param clientViews - mcp-client's server views.
 * @param definitions - the tools the host registry lists.
 */
export function joinAllServers(
  managerViews: readonly ServerViewLike[],
  clientViews: readonly ClientServerView[],
  definitions: readonly ToolDefinitionLike[],
): ServerToolsView[] {
  const byName = new Map(definitions.map(definition => [definition.name, definition]));
  const claimed = new Set(clientViews.flatMap(view => view.tools));
  const groups = groupByServer(managerViews, definitions, claimed);
  const managed = managerViews.map((view): ServerToolsView => {
    const owned = groups.get(view.name) ?? [];
    return {
      source: 'mcp-manager',
      name: view.name,
      configured: view.configured,
      status: pickStatus(view.status),
      tools: owned.slice(0, MAX_TOOLS_PER_SERVER).map(toServerTool),
      truncated: owned.length > MAX_TOOLS_PER_SERVER,
    };
  });
  const clients = clientViews.map((view): ServerToolsView => {
    const prefix = mcpToolName(view.name, '');
    const owned = view.tools
      .filter(name => name.startsWith(prefix))
      .map((name): OwnedDefinition => ({ definition: byName.get(name) ?? { name }, rawName: name.slice(prefix.length) }));
    return {
      source: 'mcp-client',
      name: view.name,
      configured: true,
      status: clientStatus(view),
      tools: owned.slice(0, MAX_TOOLS_PER_SERVER).map(toServerTool),
      truncated: owned.length > MAX_TOOLS_PER_SERVER,
      client: {
        transport: view.transport,
        enabled: view.enabled,
        ...(view.protocolVersion === undefined ? {} : { protocolVersion: view.protocolVersion }),
        ...(view.skillCount === undefined ? {} : { skillCount: view.skillCount }),
        ...(view.conflict === undefined ? {} : { conflict: { ...view.conflict } }),
      },
    };
  });
  return [...managed, ...clients];
}
