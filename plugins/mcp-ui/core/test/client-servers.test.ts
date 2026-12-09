import { test } from 'node:test';
import assert from 'node:assert/strict';

import { joinAllServers } from '../src/tool-list.ts';
import { buildClientRows, conflictHint, statusLabel, statusTone } from '../src/server-view.ts';

const repl = (state: string, extra: Record<string, unknown> = {}) => ({
  name: 'repl', transport: 'streamable-http' as const, enabled: true, state, tools: [] as string[], ...extra,
});

test('tools of a server mcp-client runs belong to its mcp-client row, even when mcp-manager has a disabled entry of the same name', () => {
  const joined = joinAllServers(
    [{ name: 'repl', configured: true, status: { state: 'disabled' } }, { name: 'fs', configured: true, status: { state: 'connected', toolCount: 1 } }],
    [repl('connected', { tools: ['mcp__repl__run_script'], protocolVersion: '2026-07-28', skillCount: 1 }) as never],
    [{ name: 'mcp__repl__run_script', description: 'run' }, { name: 'mcp__fs__read', description: 'read' }],
  );
  assert.deepEqual(joined.map(s => [s.source, s.name, s.tools.map(t => t.rawName)]), [
    ['mcp-manager', 'repl', []],
    ['mcp-manager', 'fs', ['read']],
    ['mcp-client', 'repl', ['run_script']],
  ]);
  const client = joined[2]!;
  assert.equal(client.status.state, 'connected');
  assert.equal(client.status.toolCount, 1);
  assert.deepEqual(client.client, { transport: 'streamable-http', enabled: true, protocolVersion: '2026-07-28', skillCount: 1 });
});

test('labels and tones of the mcp-client states', () => {
  assert.equal(statusLabel({ state: 'skipped' }), '已跳过');
  assert.equal(statusLabel({ state: 'invalid' }), '配置有误');
  assert.equal(statusLabel({ state: 'auth-rejected' }), '认证被拒');
  assert.equal(statusLabel({ state: 'retrying', attempt: 3 }), '重连中（第 3 次）');
  assert.equal(statusTone('skipped'), 'warn');
  assert.equal(statusTone('retrying'), 'warn');
  assert.equal(statusTone('invalid'), 'error');
  assert.equal(statusTone('auth-rejected'), 'error');
});

test('client rows follow the stored entries, with the live view when there is one', () => {
  const views = [{ name: 'a', configured: true, status: { state: 'connected', toolCount: 2 }, source: 'mcp-client' as const, tools: [], truncated: false }];
  const rows = buildClientRows({ b: { transport: 'stdio', enabled: false }, a: { transport: 'streamable-http', enabled: true } }, views);
  assert.deepEqual(rows.map(r => [r.source, r.name, r.label]), [['mcp-client', 'a', '已连接 · 2 个工具'], ['mcp-client', 'b', '已停用']]);
});

test('conflict hints say which side to disable', () => {
  const skipped = { name: 'mine', source: 'mcp-client' as const, conflict: { server: 'repl', kind: 'endpoint' as const } };
  assert.match(conflictHint(skipped, []) ?? '', /mcp-manager 中的「repl」.*同一端点.*停用「repl」/);
  const managerSide = conflictHint({ name: 'repl', source: 'mcp-manager' as const }, [skipped]);
  assert.match(managerSide ?? '', /mcp-client 中的「mine」.*跳过/);
  const handedOver = conflictHint({ name: 'repl', source: 'mcp-manager' as const, enabled: false }, [{ name: 'repl', source: 'mcp-client' as const }]);
  assert.match(handedOver ?? '', /由 mcp-client 连接/);
  assert.equal(conflictHint({ name: 'fs', source: 'mcp-manager' as const }, [skipped]), undefined);
});
