/**
 * The MCP left-nav page. It loads mcp-manager's and mcp-client's servers and
 * this plugin's tool lists, follows the combined status stream, and runs each
 * write against the revision it last read. Servers are shown in two sections,
 * one per source; the per-tool switches work the same in both, because they
 * store model-facing tool names. @module
 */
import { parseToolsPayload } from './tools-payload.ts';
import {
  buildClientRows,
  buildServerRows,
  clientDraftToForm,
  clientEntryOps,
  clientServerChangeOps,
  conflictHint,
  draftFromClientEntry,
  emptyClientDraft,
  maskValue,
  toggleDisabled,
  toggleParallel,
  type ClientServerDraft,
  type ConflictSubject,
  type ServerRow,
  type ServerToolsView,
} from '@zhangliang0115/mcp-ui-core';
import {
  readSettings,
  settingsFailureMessage,
  writeClientOps,
  writeDisabledTools,
  writeParallelTools,
  writeServerChange,
  type RemoteResult,
  type SettingsSnapshot,
} from './remote.ts';
import { draftFromEntry, draftToForm, emptyDraft, entryForForm, type ServerDraft } from './draft.ts';
import { createClientForm } from './client-form.ts';
import { createServerForm } from './form.ts';
import { createServerRow } from './rows.ts';
import type { ClientContext, ReactLike } from './types.ts';

/** What a form is editing: a new server, or the named existing one. */
type EditTarget = { readonly kind: 'new' } | { readonly kind: 'edit'; readonly name: string };

const READ_ONLY_NOTICE = '当前配置只读，无法修改 MCP 服务器';
/** One line above the list; the separator keeps the notes readable side by side. */
const PAGE_NOTE = '并行开关仅在 Code Mode 预设下生效 · 修改服务器会重建连接 · 同一个服务器只能由一边连接';
const MANAGER_NOTE = 'DSH 自带客户端。凭据用 ${credential:REF} 引用。';
const CLIENT_NOTE = 'mcp-client 插件，协议 2026-07-28（tasks、skills、listen、提问）。请求头与环境变量的值不会显示；新值可写 ${env:变量名}。';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isFailure(result: unknown): result is { ok: false; error: { message: string; code?: string } } {
  return typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false;
}

/** An `{ ok: false, message }` answer from the mcpTools remote. */
function failedMessage(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined;
  const r = result as { ok?: unknown; message?: unknown; error?: { message?: unknown } };
  if (r.ok !== false) return undefined;
  if (typeof r.message === 'string') return r.message;
  return typeof r.error?.message === 'string' ? r.error.message : '操作失败';
}

/** The Typert envelope around a direct call, when the remote returns one. */
function unwrap(result: unknown): unknown {
  if (typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === true && 'value' in result) {
    return (result as { value: unknown }).value;
  }
  return result;
}

/** The text a probe result shows. */
function probeText(name: string, result: unknown): string {
  const failed = failedMessage(result);
  if (failed !== undefined) return `探测「${name}」失败：${failed}`;
  const r = result as { protocolVersion?: string; tools?: string[]; skillCount?: number };
  const skills = r.skillCount === undefined ? '' : `，${String(r.skillCount)} 个 skill`;
  return `探测「${name}」成功：协议 ${r.protocolVersion ?? '未知'}，${String(r.tools?.length ?? 0)} 个工具${skills}`;
}

/** Under the header of an mcp-client row: the conflict, or why it is not connected. */
function clientHint(view: ServerToolsView | undefined, subjects: readonly ConflictSubject[], name: string): string | undefined {
  const conflict = view?.client?.conflict;
  const hint = conflictHint({ name, source: 'mcp-client', ...(conflict === undefined ? {} : { conflict }) }, subjects);
  if (hint !== undefined) return hint;
  const status = view?.status;
  if (status === undefined) return undefined;
  if ((status.state === 'skipped' || status.state === 'invalid') && status.reason !== undefined) return status.reason;
  if ((status.state === 'retrying' || status.state === 'auth-rejected') && status.lastError !== undefined) return `上次错误：${status.lastError}`;
  return undefined;
}

/**
 * @param react - the React functions from the module loader.
 * @param ctx - the client context carrying the remote namespaces.
 * @returns the section component for the settings navigation.
 */
export function createMcpSection(react: ReactLike, ctx: ClientContext): () => unknown {
  const h = react.createElement;
  const Row = createServerRow(react);
  const Form = createServerForm(react);
  const ClientForm = createClientForm(react);

  return function McpSection(): unknown {
    const [snapshot, setSnapshot] = react.useState<RemoteResult<SettingsSnapshot> | undefined>(undefined);
    const [views, setViews] = react.useState<ServerToolsView[]>([]);
    const [notice, setNotice] = react.useState<string | undefined>(undefined);
    const [info, setInfo] = react.useState<string | undefined>(undefined);
    const [editing, setEditing] = react.useState<EditTarget | undefined>(undefined);
    const [draft, setDraft] = react.useState<ServerDraft>(emptyDraft());
    const [formErrors, setFormErrors] = react.useState<string[]>([]);
    const [clientEditing, setClientEditing] = react.useState<EditTarget | undefined>(undefined);
    const [clientDraft, setClientDraft] = react.useState<ClientServerDraft>(emptyClientDraft());
    const [clientErrors, setClientErrors] = react.useState<string[]>([]);

    const reload = async (): Promise<void> => {
      try {
        setSnapshot(await readSettings(ctx.remote.settings));
      } catch (error) {
        setNotice(messageOf(error));
      }
    };

    react.useEffect(() => {
      void reload();
      return ctx.remote.$on('settings/document-updated', () => { void reload(); });
    }, []);

    react.useEffect(() => {
      const controller = new AbortController();
      void (async () => {
        try {
          for await (const payload of ctx.remote.mcpTools.watch(controller.signal)) {
            const servers = parseToolsPayload(payload);
            if (servers === undefined) setNotice('收到的服务器列表格式不对，已忽略这一次更新');
            else setViews(servers);
          }
        } catch (error) {
          if (!controller.signal.aborted) setNotice(messageOf(error));
        }
      })();
      return () => controller.abort();
    }, []);

    const loaded = snapshot?.ok === true ? snapshot.value : undefined;
    const managerViews = views.filter(view => view.source === 'mcp-manager');
    const clientViews = views.filter(view => view.source === 'mcp-client');
    const rows: ServerRow[] = loaded === undefined ? [] : buildServerRows(loaded.servers, managerViews);
    const clientEntries = loaded?.client?.entries ?? {};
    const clientRows: ServerRow[] = loaded?.client === undefined
      ? []
      : buildClientRows(
        Object.fromEntries(Object.entries(clientEntries).map(([name, entry]) => [name, {
          transport: typeof entry.value.transport === 'string' ? entry.value.transport : 'stdio',
          enabled: entry.value.enabled !== false,
        }])),
        views,
      );
    const clientSubjects: ConflictSubject[] = clientRows.map((row) => {
      const conflict = clientViews.find(view => view.name === row.name)?.client?.conflict;
      return { name: row.name, source: 'mcp-client', ...(conflict === undefined ? {} : { conflict }) };
    });

    /** Run one settings write, then refresh the page from the host. */
    const writeSettings = async (action: () => Promise<RemoteResult<unknown>>): Promise<boolean> => {
      const result = await action();
      if (result.ok) {
        setNotice(undefined);
        await reload();
        return true;
      }
      setNotice(settingsFailureMessage(result.error));
      await reload();
      return false;
    };

    const requireLoaded = (): SettingsSnapshot | undefined => {
      if (loaded === undefined) setNotice('配置还没有加载完成，请稍后再试');
      else if (!loaded.writable) setNotice(READ_ONLY_NOTICE);
      return loaded !== undefined && loaded.writable ? loaded : undefined;
    };

    const saveServer = async (submitted: ServerDraft): Promise<void> => {
      const current = requireLoaded();
      if (current === undefined || editing === undefined) return;
      const result = draftToForm(submitted);
      if (!result.ok) {
        setFormErrors(result.errors);
        return;
      }
      const name = result.form.name;
      if (editing.kind === 'new' && name in current.servers) {
        setFormErrors([`已存在名为「${name}」的服务器`]);
        return;
      }
      const saved = await writeSettings(() => writeServerChange(ctx.remote.settings, current.serversRevision, {
        kind: 'upsert',
        name,
        entry: entryForForm(result.form),
      }));
      if (saved) {
        setEditing(undefined);
        setFormErrors([]);
      }
    };

    const saveClientServer = async (submitted: ClientServerDraft): Promise<void> => {
      const current = requireLoaded();
      if (current?.client === undefined || clientEditing === undefined) return;
      const stored = clientEditing.kind === 'edit' ? current.client.entries[clientEditing.name] : undefined;
      const result = clientDraftToForm(submitted, {
        isNew: clientEditing.kind === 'new',
        existing: Object.keys(current.client.entries),
        ...(stored === undefined ? {} : { stored }),
      });
      if (!result.ok) {
        setClientErrors(result.errors);
        return;
      }
      const ops = clientEntryOps(result.form, stored);
      const revision = current.client.revision;
      const saved = ops.length === 0 || await writeSettings(() => writeClientOps(ctx.remote.settings, revision, ops));
      if (saved) {
        setClientEditing(undefined);
        setClientErrors([]);
      }
    };

    const removeServer = (name: string): Promise<boolean> | undefined => {
      const current = requireLoaded();
      if (current === undefined) return undefined;
      return writeSettings(() => writeServerChange(ctx.remote.settings, current.serversRevision, { kind: 'remove', name }));
    };

    const setEnabled = (name: string, enabled: boolean): void => {
      const current = requireLoaded();
      if (current === undefined) return;
      void writeSettings(() => writeServerChange(ctx.remote.settings, current.serversRevision, { kind: 'enabled', name, enabled }));
    };

    const changeClient = (change: Parameters<typeof clientServerChangeOps>[0]): void => {
      const current = requireLoaded();
      if (current?.client === undefined) return;
      const revision = current.client.revision;
      void writeSettings(() => writeClientOps(ctx.remote.settings, revision, clientServerChangeOps(change)));
    };

    const restart = async (name: string): Promise<void> => {
      try {
        const result = await ctx.remote.mcpManager.restart(name);
        if (isFailure(result)) setNotice(settingsFailureMessage(result.error));
        else setNotice(undefined);
      } catch (error) {
        setNotice(messageOf(error));
      }
    };

    const restartClient = async (name: string): Promise<void> => {
      try {
        const result = unwrap(await ctx.remote.mcpTools.restartClient(name));
        setNotice(failedMessage(result));
      } catch (error) {
        setNotice(messageOf(error));
      }
    };

    const probeClient = async (name: string): Promise<void> => {
      setNotice(undefined);
      setInfo(`正在探测「${name}」…`);
      try {
        const result = unwrap(await ctx.remote.mcpTools.probeClient(name));
        if (failedMessage(result) === undefined) setInfo(probeText(name, result));
        else {
          setInfo(undefined);
          setNotice(probeText(name, result));
        }
      } catch (error) {
        setInfo(undefined);
        setNotice(messageOf(error));
      }
    };

    const toggleTool = (pattern: string, enabled: boolean): void => {
      const current = requireLoaded();
      if (current === undefined) return;
      const next = toggleParallel(current.parallelTools, pattern, enabled);
      void writeSettings(() => writeParallelTools(ctx.remote.settings, current.parallelRevision, next));
    };

    const toggleDisabledTool = (fullName: string, disabled: boolean): void => {
      const current = requireLoaded();
      if (current === undefined) return;
      const result = toggleDisabled(current.disabledTools, fullName, disabled);
      if (!result.ok) {
        setNotice(`${fullName} 由 ${result.cover} 禁用，不能单独启用`);
        return;
      }
      void writeSettings(() => writeDisabledTools(ctx.remote.settings, current.parallelRevision, result.list));
    };

    const maskedKeys = (name: string): string[] => {
      const entry = loaded?.servers[name];
      if (entry === undefined) return [];
      const values = { ...entry.env, ...entry.headers };
      return Object.keys(values).filter(key => maskValue(values[key] ?? '') !== (values[key] ?? ''));
    };

    const toolProps = {
      parallelTools: loaded?.parallelTools ?? [],
      disabledTools: loaded?.disabledTools ?? [],
      onToggleTool: toggleTool,
      onToggleDisabled: toggleDisabledTool,
    };

    const rowElements = rows.map((row) => {
      const entry = loaded?.servers[row.name];
      const hint = conflictHint({ name: row.name, source: 'mcp-manager', enabled: row.enabled }, clientSubjects);
      return h(Row, {
        key: `mcp-manager:${row.name}`,
        row,
        masked: maskedKeys(row.name),
        ...(hint === undefined ? {} : { hint }),
        ...toolProps,
        server: managerViews.find(view => view.name === row.name),
        onToggleEnabled: (enabled: boolean) => setEnabled(row.name, enabled),
        onRestart: () => { void restart(row.name); },
        onEdit: () => {
          if (entry === undefined) return;
          setDraft(draftFromEntry(row.name, entry));
          setFormErrors([]);
          setEditing({ kind: 'edit', name: row.name });
        },
        onDelete: () => { void removeServer(row.name); },
      });
    });

    const clientElements = clientRows.map((row) => {
      const entry = clientEntries[row.name];
      const view = clientViews.find(v => v.name === row.name);
      const secrets = { ...entry?.secrets.env, ...entry?.secrets.headers };
      const hint = clientHint(view, [], row.name);
      const detail = view?.client?.protocolVersion === undefined
        ? undefined
        : `${view.client.protocolVersion}${view.client.skillCount === undefined ? '' : ` · ${String(view.client.skillCount)} 个 skill`}`;
      return h(Row, {
        key: `mcp-client:${row.name}`,
        row,
        masked: Object.keys(secrets).filter(key => secrets[key] === true),
        missing: Object.keys(secrets).filter(key => secrets[key] === false),
        ...(hint === undefined ? {} : { hint }),
        ...(detail === undefined ? {} : { detail }),
        ...toolProps,
        server: view,
        onToggleEnabled: (enabled: boolean) => changeClient({ kind: 'enabled', name: row.name, enabled }),
        onRestart: () => { void restartClient(row.name); },
        onProbe: () => { void probeClient(row.name); },
        onEdit: () => {
          if (entry === undefined) return;
          setClientDraft(draftFromClientEntry(entry));
          setClientErrors([]);
          setClientEditing({ kind: 'edit', name: row.name });
        },
        onDelete: () => changeClient({ kind: 'remove', name: row.name }),
      });
    });

    const loadError = snapshot !== undefined && snapshot.ok === false ? snapshot.error.message : undefined;
    const managerSection = h('section', { className: 'mcp-source', 'aria-label': 'mcp-manager 服务器' },
      h('h3', null, 'mcp-manager（DSH 自带客户端）'),
      h('p', { className: 'mcp-notes' }, MANAGER_NOTE),
      editing === undefined
        ? h('button', {
          type: 'button',
          onClick: () => {
            setDraft(emptyDraft());
            setFormErrors([]);
            setEditing({ kind: 'new' });
          },
        }, '添加服务器')
        : h(Form, {
          key: editing.kind === 'new' ? 'new' : `edit-${editing.name}`,
          initial: draft,
          isNew: editing.kind === 'new',
          errors: formErrors,
          onSave: (next: ServerDraft) => { setDraft(next); void saveServer(next); },
          onCancel: () => setEditing(undefined),
        }),
      rowElements.length === 0 && loaded !== undefined
        ? h('p', null, '还没有 MCP 服务器。')
        : h('div', { className: 'mcp-list' }, ...rowElements));
    const clientSection = loaded?.client === undefined
      ? (loaded === undefined ? null : h('p', { className: 'mcp-notes' }, '没有检测到 mcp-client 插件（0.3.0 或更新），只显示 DSH 自带客户端的服务器。'))
      : h('section', { className: 'mcp-source', 'aria-label': 'mcp-client 服务器' },
        h('h3', null, 'mcp-client（新协议）'),
        h('p', { className: 'mcp-notes' }, CLIENT_NOTE),
        clientEditing === undefined
          ? h('button', {
            type: 'button',
            onClick: () => {
              setClientDraft(emptyClientDraft());
              setClientErrors([]);
              setClientEditing({ kind: 'new' });
            },
          }, '添加 mcp-client 服务器')
          : h(ClientForm, {
            key: clientEditing.kind === 'new' ? 'client-new' : `client-edit-${clientEditing.name}`,
            initial: clientDraft,
            isNew: clientEditing.kind === 'new',
            errors: clientErrors,
            onSave: (next: ClientServerDraft) => { setClientDraft(next); void saveClientServer(next); },
            onCancel: () => setClientEditing(undefined),
          }),
        clientElements.length === 0
          ? h('p', null, '还没有 mcp-client 服务器。')
          : h('div', { className: 'mcp-list' }, ...clientElements));
    return h('div', { className: 'mcp-page' },
      h('h2', null, 'MCP 服务器'),
      h('p', { className: 'mcp-notes' }, PAGE_NOTE),
      loadError === undefined ? null : h('p', { className: 'mcp-errors', role: 'alert' }, loadError),
      notice === undefined ? null : h('p', { className: 'mcp-errors', role: 'alert' }, notice),
      info === undefined ? null : h('p', { className: 'mcp-notes', role: 'status' }, info),
      loaded !== undefined && !loaded.writable ? h('p', null, READ_ONLY_NOTICE) : null,
      managerSection,
      clientSection);
  };
}
