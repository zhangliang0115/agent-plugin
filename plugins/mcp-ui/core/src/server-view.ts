/**
 * Display helpers for the server list: status labels, masked secret values, and
 * the row model that joins stored entries with live manager views. @module
 */

/** A live status as the manager reports it. Only the fields the labels read are typed. */
export interface StatusLike {
  readonly state: string;
  readonly toolCount?: number;
  readonly attempt?: number;
  readonly reason?: string;
  readonly lastError?: string;
}

/** One list view from `ctx.remote.mcpManager.watch`. */
export interface ServerViewLike {
  readonly name: string;
  readonly configured: boolean;
  readonly status: StatusLike;
}

/** Only the stored fields the list shows. */
export interface StoredEntryLike {
  readonly transport: string;
  readonly enabled: boolean;
}

/** One row of the server list. */
export interface ServerRow {
  /** Which client runs the server. */
  readonly source: 'mcp-manager' | 'mcp-client';
  readonly name: string;
  readonly configured: boolean;
  readonly transport: string | undefined;
  readonly enabled: boolean;
  readonly label: string;
  readonly status: StatusLike | undefined;
}

const MASK = '••••••';
const CREDENTIAL_TEMPLATE = /^\$\{credential:[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * Show a secret value without revealing it. Credential templates name a
 * reference, not a secret, so they stay readable.
 * @param value - stored env or header value.
 */
export function maskValue(value: string): string {
  if (value === '') return '';
  return CREDENTIAL_TEMPLATE.test(value) ? value : MASK;
}

/** How a live state is drawn: the colour of its dot. */
export type StatusTone = 'ok' | 'warn' | 'error' | 'idle';

/**
 * Tone of one live state. Unknown states read as idle so a new manager state never breaks the page.
 * @param state - `status.state` from the manager, if any.
 */
export function statusTone(state: string | undefined): StatusTone {
  switch (state) {
    case 'connected':
      return 'ok';
    case 'connecting':
    case 'reconnecting':
    case 'retrying':
    case 'skipped':
    case 'waiting-credentials':
      return 'warn';
    case 'failed':
    case 'invalid':
    case 'auth-rejected':
      return 'error';
    default:
      return 'idle';
  }
}

/**
 * The Chinese label for one live status.
 * @param status - status from a list view.
 */
export function statusLabel(status: StatusLike): string {
  switch (status.state) {
    case 'connected':
      return `已连接 · ${String(status.toolCount ?? 0)} 个工具`;
    case 'connecting':
      return '连接中';
    case 'reconnecting':
    case 'retrying':
      return `重连中（第 ${String(status.attempt ?? 0)} 次）`;
    case 'skipped':
      return '已跳过';
    case 'invalid':
      return '配置有误';
    case 'auth-rejected':
      return '认证被拒';
    case 'waiting-credentials':
      return '等待凭据';
    case 'disabled':
      return '已停用';
    case 'closed':
      return '已关闭';
    case 'failed':
      return failedLabel(status);
    default:
      return status.state;
  }
}

function idleLabel(enabled: boolean): string {
  return enabled ? '未运行' : '已停用';
}

function failedLabel(status: StatusLike): string {
  if (status.reason === 'load') return '加载失败';
  if (status.reason === 'cleanup') return '清理失败，需重启 DSH';
  return '连接失败';
}

/**
 * Join stored entries with live views. Configured entries come first in name
 * order. A view with no stored entry, such as a retained cleanup failure, is
 * appended as unconfigured.
 * @param entries - stored entries keyed by server name.
 * @param views - the latest list from the manager.
 */
export function buildServerRows(
  entries: Readonly<Record<string, StoredEntryLike>>,
  views: readonly ServerViewLike[],
): ServerRow[] {
  const viewByName = new Map(views.map(view => [view.name, view]));
  const configured = Object.keys(entries).sort().map((name): ServerRow => {
    const entry = entries[name] as StoredEntryLike;
    const view = viewByName.get(name);
    const status = view?.status;
    return {
      source: 'mcp-manager',
      name,
      configured: true,
      transport: entry.transport,
      enabled: entry.enabled,
      label: status === undefined ? idleLabel(entry.enabled) : statusLabel(status),
      status,
    };
  });
  const unconfigured = views
    .filter(view => !view.configured || !(view.name in entries))
    .map((view): ServerRow => ({
      source: 'mcp-manager',
      name: view.name,
      configured: false,
      transport: undefined,
      enabled: false,
      label: statusLabel(view.status),
      status: view.status,
    }));
  return [...configured, ...unconfigured];
}

/** One live view with its source, as the page holds it. */
export interface SourcedViewLike extends ServerViewLike {
  readonly source: 'mcp-manager' | 'mcp-client';
}

/**
 * Rows of the mcp-client section: every stored entry in name order, labelled
 * from the client's live view of the same name.
 * @param entries - stored mcp-client entries keyed by server name.
 * @param views - the latest list; only `mcp-client` views are used.
 */
export function buildClientRows(
  entries: Readonly<Record<string, StoredEntryLike>>,
  views: readonly SourcedViewLike[],
): ServerRow[] {
  const viewByName = new Map(views.filter(view => view.source === 'mcp-client').map(view => [view.name, view]));
  return Object.keys(entries).sort().map((name): ServerRow => {
    const entry = entries[name] as StoredEntryLike;
    const status = entry.enabled ? viewByName.get(name)?.status : { state: 'disabled' };
    return {
      source: 'mcp-client',
      name,
      configured: true,
      transport: entry.transport,
      enabled: entry.enabled,
      label: status === undefined ? idleLabel(entry.enabled) : statusLabel(status),
      status,
    };
  });
}

/** What {@link conflictHint} reads about a server. */
export interface ConflictSubject {
  readonly name: string;
  readonly source: 'mcp-manager' | 'mcp-client';
  /** For an mcp-manager row: whether the entry is enabled. */
  readonly enabled?: boolean;
  /** For an mcp-client row: the mcp-manager server that keeps it from connecting. */
  readonly conflict?: { readonly server: string; readonly kind: 'name' | 'endpoint' };
}

function matchLabel(kind: 'name' | 'endpoint'): string {
  return kind === 'name' ? '同名' : '连接同一端点';
}

/**
 * The line that tells the user which side to disable when both clients name
 * the same server. Undefined when there is nothing to say.
 * @param subject - the row being drawn.
 * @param clients - every mcp-client server, with its conflict when skipped.
 */
export function conflictHint(subject: ConflictSubject, clients: readonly ConflictSubject[]): string | undefined {
  if (subject.source === 'mcp-client') {
    const c = subject.conflict;
    if (c === undefined) return undefined;
    return `mcp-manager 中的「${c.server}」仍启用（${matchLabel(c.kind)}），所以这里没有连接。要改用 mcp-client，请在上方 mcp-manager 区域停用「${c.server}」。`;
  }
  const blocked = clients.find(client => client.conflict?.server === subject.name);
  if (blocked?.conflict !== undefined) {
    return `mcp-client 中的「${blocked.name}」因与这一条${matchLabel(blocked.conflict.kind)}而被跳过。两边只能启用一个：要用 mcp-client，请停用这一条。`;
  }
  if (subject.enabled === false && clients.some(client => client.name === subject.name)) {
    return `这一条已停用，同名服务器由 mcp-client 连接。`;
  }
  return undefined;
}
