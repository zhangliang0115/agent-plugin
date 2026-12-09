import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { createMcpSection } from '../src/client/page.ts';
import { KEEP_SECRET } from '@zhangliang0115/mcp-ui-core';

/**
 * A small stand-in for React: elements are plain objects, function components
 * are expanded with hooks keyed by their position, and effects run once. Enough
 * to read the page's rendered structure and press its buttons under node:test.
 */
interface Node { type: unknown; props: Record<string, unknown>; children: unknown[] }

function fakeReact() {
  const state = new Map<string, unknown>();
  const ran = new Set<string>();
  let path = '';
  let hook = 0;
  let dirty = false;
  const react = {
    createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, props: props ?? {}, children }),
    useState<T>(initial: T): [T, (next: T | ((previous: T) => T)) => void] {
      const key = `${path}#${hook++}`;
      if (!state.has(key)) state.set(key, initial);
      return [state.get(key) as T, (next) => {
        const value = typeof next === 'function' ? (next as (p: T) => T)(state.get(key) as T) : next;
        state.set(key, value);
        dirty = true;
      }];
    },
    useEffect(effect: () => void | (() => void)): void {
      const key = `${path}#${hook++}`;
      if (ran.has(key)) return;
      ran.add(key);
      effect();
    },
  };
  const expand = (node: unknown, at: string): unknown => {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${at}.${i}`));
    if (typeof node !== 'object' || node === null) return node;
    const element = node as Node;
    const key = element.props.key === undefined ? '' : `[${String(element.props.key)}]`;
    if (typeof element.type === 'function') {
      const outer = path;
      const outerHook = hook;
      path = `${at}${key}`;
      hook = 0;
      const rendered = (element.type as (props: unknown) => unknown)({ ...element.props, children: element.children });
      const result = expand(rendered, `${path}/`);
      path = outer;
      hook = outerHook;
      return result;
    }
    return { ...element, children: element.children.map((child, i) => expand(child, `${at}${key}.${i}`)) };
  };
  return {
    react,
    async render(component: () => unknown): Promise<Node> {
      let tree: unknown;
      for (let i = 0; i < 20; i += 1) {
        dirty = false;
        tree = expand(react.createElement(component, null), 'root');
        await new Promise((r) => setTimeout(r, 5));
        if (!dirty) break;
      }
      return tree as Node;
    },
  };
}

function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node !== 'object' || node === null) return '';
  return (node as Node).children.map(textOf).join('');
}

function findAll(node: unknown, match: (n: Node) => boolean, out: Node[] = []): Node[] {
  if (Array.isArray(node)) { for (const child of node) findAll(child, match, out); return out; }
  if (typeof node !== 'object' || node === null) return out;
  const n = node as Node;
  if (match(n)) out.push(n);
  for (const child of n.children) findAll(child, match, out);
  return out;
}

const card = (tree: Node, label: string) => findAll(tree, n => n.type === 'section' && n.props['aria-label'] === label)[0];
const cards = (section: Node | undefined) => findAll(section, n => n.type === 'section' && n.props.className === 'mcp-card');
const button = (scope: unknown, caption: string) => findAll(scope, n => n.type === 'button' && textOf(n) === caption)[0];

function remote(token: string) {
  const mutations: Array<{ ns: string; ops: unknown; revision: number | undefined }> = [];
  const calls: string[] = [];
  const payload = [
    { source: 'mcp-manager', name: 'repl', configured: true, status: { state: 'disabled' }, tools: [], truncated: false },
    {
      source: 'mcp-client', name: 'repl', configured: true, status: { state: 'connected', toolCount: 1 },
      tools: [{ name: 'mcp__repl__run_script', rawName: 'run_script', description: 'Run a script', descriptionTruncated: false }],
      truncated: false, client: { transport: 'streamable-http', enabled: true, protocolVersion: '2026-07-28', skillCount: 1 },
    },
    {
      source: 'mcp-client', name: 'mine', configured: true, status: { state: 'skipped', reason: 'mcp-manager server "fs" already connects to the same endpoint; disable it there' },
      tools: [], truncated: false, client: { transport: 'stdio', enabled: true, conflict: { server: 'fs', kind: 'endpoint' } },
    },
  ];
  return {
    mutations,
    calls,
    ctx: {
      slots: { inject: () => undefined, register: () => undefined },
      plugin: () => undefined,
      remote: {
        $on: () => () => undefined,
        $mount: async () => async () => undefined,
        mcpManager: { restart: async (name: string) => { calls.push(`manager.restart:${name}`); return { ok: true, value: undefined }; } },
        mcpTools: {
          async* watch(signal: AbortSignal) {
            yield payload;
            await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
          },
          restartClient: async (name: string) => { calls.push(`client.restart:${name}`); return { ok: true, value: { ok: true } }; },
          probeClient: async (name: string) => { calls.push(`client.probe:${name}`); return { ok: true, value: { ok: true, protocolVersion: '2026-07-28', tools: ['mcp__repl__run_script'], skillCount: 1 } }; },
        },
        settings: {
          describe: async () => ({
            ok: true,
            value: {
              writable: true,
              namespaces: [
                { ns: 'mcp-manager', revision: 1, value: { servers: { repl: { transport: 'streamable-http', command: '', args: [], env: {}, cwd: '', url: 'http://localhost:8787/mcp', headers: { Authorization: token }, enabled: false, startupTimeoutMs: 30000 }, fs: { transport: 'stdio', command: 'fs-server', args: [], env: {}, cwd: '', url: '', headers: {}, enabled: true, startupTimeoutMs: 30000 } } } },
                { ns: 'mcp-ui', revision: 2, value: { parallelTools: [], disabledTools: [] } },
                {
                  ns: 'mcp-client', revision: 3,
                  value: { servers: { repl: { transport: 'streamable-http', url: 'http://localhost:8787/mcp', enabled: true, toolCallTimeoutMs: 120000, auth: {} }, mine: { transport: 'stdio', command: 'fs-server', enabled: true, toolCallTimeoutMs: 120000, auth: {} } } },
                  secrets: [{ path: ['servers', 'repl', 'headers', 'Authorization'], set: true }],
                },
              ],
            },
          }),
          mutate: async (ns: string, ops: unknown, revision: number | undefined) => { mutations.push({ ns, ops, revision }); return { ok: true, value: {} }; },
        },
      },
    },
  };
}

test('the page shows both sources with tags, conflict hints and hidden values, and no secret reaches the tree', async () => {
  const token = `Bearer t-${randomBytes(12).toString('hex')}`;
  const { react, render } = fakeReact();
  const { ctx } = remote(token);
  const tree = await render(createMcpSection(react as never, ctx as never) as () => unknown);
  const manager = card(tree, 'mcp-manager 服务器');
  const client = card(tree, 'mcp-client 服务器');
  assert.match(textOf(manager), /mcp-manager（DSH 自带客户端）/);
  assert.match(textOf(client), /mcp-client（新协议）/);
  const managerRepl = cards(manager).find(c => /repl/.test(textOf(c)))!;
  assert.match(textOf(managerRepl), /mcp-manager/);
  assert.match(textOf(managerRepl), /这一条已停用，同名服务器由 mcp-client 连接。/);
  const managerFs = cards(manager).find(c => /fs/.test(textOf(c)))!;
  assert.match(textOf(managerFs), /mcp-client 中的「mine」因与这一条连接同一端点而被跳过/);
  const [mine, clientRepl] = cards(client);
  assert.match(textOf(clientRepl), /mcp-client.*streamable-http.*已连接 · 1 个工具.*2026-07-28 · 1 个 skill/);
  assert.match(textOf(clientRepl), /敏感值已隐藏：Authorization/);
  assert.match(textOf(mine), /已跳过/);
  assert.match(textOf(mine), /mcp-manager 中的「fs」仍启用（连接同一端点）.*停用「fs」/);
  assert.equal(JSON.stringify(tree, (_k, v) => (typeof v === 'function' ? undefined : v)).includes(token), false, 'a secret value is in the rendered tree');
});

test('the per-tool switches of an mcp-client server write the full tool name to the mcp-ui lists', async () => {
  const { react, render } = fakeReact();
  const { ctx, mutations } = remote('x');
  let tree = await render(createMcpSection(react as never, ctx as never) as () => unknown);
  const clientRepl = () => cards(card(tree, 'mcp-client 服务器'))[1]!;
  (findAll(clientRepl(), n => n.type === 'button' && n.props['aria-expanded'] !== undefined)[0]!.props.onClick as () => void)();
  tree = await render(createMcpSection(react as never, ctx as never) as () => unknown);
  const enable = findAll(clientRepl(), n => n.type === 'input' && n.props['aria-label'] === 'run_script 启用')[0]!;
  (enable.props.onChange as (e: unknown) => void)({ target: { checked: false } });
  await new Promise((r) => setTimeout(r, 10));
  const parallel = findAll(clientRepl(), n => n.type === 'input' && n.props['aria-label'] === 'run_script 支持并行')[0]!;
  (parallel.props.onChange as (e: unknown) => void)({ target: { checked: true } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(mutations, [
    { ns: 'mcp-ui', ops: [{ op: 'set', path: ['disabledTools'], value: ['mcp__repl__run_script'] }], revision: 2 },
    { ns: 'mcp-ui', ops: [{ op: 'set', path: ['parallelTools'], value: ['mcp__repl__run_script'] }], revision: 2 },
  ]);
});

test('editing an mcp-client server keeps the hidden header and sends only the changed field; restart and probe go to mcp-client', async () => {
  const { react, render } = fakeReact();
  const { ctx, mutations, calls } = remote('x');
  const section = createMcpSection(react as never, ctx as never) as () => unknown;
  let tree = await render(section);
  const clientRepl = () => cards(card(tree, 'mcp-client 服务器'))[1]!;
  (button(clientRepl(), '重启')!.props.onClick as () => void)();
  (button(clientRepl(), '探测')!.props.onClick as () => void)();
  (button(clientRepl(), '编辑')!.props.onClick as () => void)();
  tree = await render(section);
  assert.match(textOf(tree), /探测「repl」成功：协议 2026-07-28，1 个工具，1 个 skill/);
  const form = findAll(tree, n => n.props.className === 'mcp-form')[0]!;
  const field = (caption: string) => findAll(form, n => n.props.className === 'mcp-field' && textOf(n.children[0]).startsWith(caption))[0]!.children[1] as Node;
  assert.equal(field('请求头').props.value, `Authorization=${KEEP_SECRET}`);
  (field('地址 url').props.onChange as (e: unknown) => void)({ target: { value: 'http://localhost:9999/mcp' } });
  tree = await render(section);
  const form2 = findAll(tree, n => n.props.className === 'mcp-form')[0]!;
  (button(form2, '保存')!.props.onClick as () => void)();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, ['client.restart:repl', 'client.probe:repl']);
  assert.deepEqual(mutations, [{ ns: 'mcp-client', ops: [{ op: 'set', path: ['servers', 'repl', 'url'], value: 'http://localhost:9999/mcp' }], revision: 3 }]);
});
