import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createToolsSource, type HostLike } from '../src/tools-source.ts';
import { McpToolsServiceImpl } from '../src/tools-service.ts';
import { watchTools } from '../src/tools-watch.ts';
import { createDisabledToolGate } from '../src/pre-execute-gate.ts';
import { createParallelService } from '../src/parallel-service.ts';
import { createDisabledService } from '../src/disabled-service.ts';
import { toolCheckState, toolEnableState } from '../src/client/tool-state.ts';
import { serverPattern } from '@zhangliang0115/mcp-ui-core';

const CLIENT_VIEW = {
  name: 'repl', transport: 'streamable-http', enabled: true, state: 'connected', protocolVersion: '2026-07-28',
  tools: ['mcp__repl__run_script'], skillCount: 1,
};

function host(client: unknown): HostLike & { fire(event: string): void; restarts: string[] } {
  const handlers = new Map<string, Set<() => void>>();
  const restarts: string[] = [];
  return {
    restarts,
    get(name: string): unknown {
      if (name === 'mcpManager') return { list: () => [{ name: 'repl', configured: true, status: { state: 'disabled' } }] };
      if (name === 'tools') return { definitions: () => [{ name: 'mcp__repl__run_script', description: 'Run a script' }] };
      if (name === 'mcpClient') return client;
      return undefined;
    },
    on(event: string, handler: () => void): () => void {
      const set = handlers.get(event) ?? new Set();
      set.add(handler);
      handlers.set(event, set);
      return () => { set.delete(handler); };
    },
    fire(event: string): void { for (const handler of [...(handlers.get(event) ?? [])]) handler(); },
  };
}

function clientService(views: unknown[], restarts: string[] = []) {
  return {
    list: () => views,
    restart: async (name: string) => { restarts.push(name); if (name === 'off') throw new Error('mcp-client: server "off" is not running (disabled)'); },
    probe: async (name: string) => (name === 'repl' ? { ok: true, protocolVersion: '2026-07-28', tools: ['mcp__repl__run_script'], skillCount: 1 } : { ok: false, message: 'no server' }),
  };
}

test('the stream carries both sources, and the mcp-client row owns its tools', async () => {
  const source = createToolsSource(host(clientService([CLIENT_VIEW])));
  const controller = new AbortController();
  const first = await watchTools(source, controller.signal)[Symbol.asyncIterator]().next();
  controller.abort();
  const servers = first.value ?? [];
  assert.deepEqual(servers.map((s: any) => [s.source, s.name, s.status.state, s.tools.map((t: any) => t.name)]), [
    ['mcp-manager', 'repl', 'disabled', []],
    ['mcp-client', 'repl', 'connected', ['mcp__repl__run_script']],
  ]);
  assert.equal(servers[1]?.client?.protocolVersion, '2026-07-28');
});

test('without mcp-client, or with a malformed service, the stream carries mcp-manager only', () => {
  assert.deepEqual(createToolsSource(host(undefined)).clientViews(), []);
  assert.deepEqual(createToolsSource(host({ list: () => [{ name: 1 }] })).clientViews(), []);
  assert.deepEqual(createToolsSource(host({ list: () => { throw new Error('x'); } })).clientViews(), []);
});

test('an mcp-client status event notifies the stream', () => {
  const h = host(clientService([CLIENT_VIEW]));
  const source = createToolsSource(h);
  let calls = 0;
  const off = source.onChange(() => { calls += 1; });
  h.fire('mcp-client/status');
  off();
  assert.equal(calls, 1);
});

test('restart and probe of an mcp-client server go through the mcpTools remote and report failures as results', async () => {
  const restarts: string[] = [];
  const service = new McpToolsServiceImpl(createToolsSource(host(clientService([CLIENT_VIEW], restarts))));
  assert.deepEqual(await service.restartClient('repl'), { ok: true });
  assert.deepEqual(await service.restartClient('off'), { ok: false, message: 'mcp-client: server "off" is not running (disabled)' });
  assert.deepEqual(restarts, ['repl', 'off']);
  assert.deepEqual(await service.probeClient('repl'), { ok: true, protocolVersion: '2026-07-28', tools: ['mcp__repl__run_script'], skillCount: 1 });
  const missing = new McpToolsServiceImpl(createToolsSource(host(undefined)));
  assert.equal((await missing.restartClient('repl')).ok, false);
  assert.match((await missing.probeClient('repl') as { message: string }).message, /mcp-client/);
});

test('the per-tool switches of an mcp-client row store names that the deny gate and the parallel service act on', async () => {
  // The row's tool, as the stream gives it to the page.
  const tool = { server: 'repl', rawName: 'run_script' };
  const enable = toolEnableState(tool.server, tool.rawName, []);
  const parallel = toolCheckState(tool.server, tool.rawName, []);
  assert.equal(enable.fullName, 'mcp__repl__run_script');
  assert.equal(parallel.fullName, 'mcp__repl__run_script');
  // Unticking 启用 stores the full name; the gate refuses a call to the tool mcp-client registered under that name.
  const disabled = [enable.fullName];
  const decision = await createDisabledToolGate(() => disabled)({ name: 'mcp__repl__run_script' }, async () => ({ kind: 'allow' }));
  assert.deepEqual(decision, { kind: 'deny', reason: '工具 mcp__repl__run_script 已被用户在 MCP 设置里禁用。' });
  assert.equal(createDisabledService(() => disabled).isDisabled('mcp__repl__run_script'), true);
  // Ticking 支持并行 stores the same name; Code Mode asks mcpParallel by that name.
  assert.equal(createParallelService(() => [parallel.fullName]).isParallel('mcp__repl__run_script'), true);
  assert.equal(createParallelService(() => [serverPattern('repl')]).isParallel('mcp__repl__run_script'), true);
});
