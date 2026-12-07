// hook-allow: localhost-only test fetch, no external egress
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';

import { assemble } from '../src/assembly.ts';

const INDEX = new URL('../src/index.ts', import.meta.url).pathname;

test('stdio bridge forwards JSON-RPC to the HTTP daemon', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'repl-stdio-'));
  const assembly = await assemble({ root, log: () => undefined });
  await new Promise<void>((resolve) => assembly.server.listen(0, '127.0.0.1', resolve));
  const address = assembly.server.address();
  assert.ok(address !== null && typeof address === 'object');
  const base = `http://127.0.0.1:${(address as AddressInfo).port}/mcp`;

  const bridge = spawn(process.execPath, [INDEX, '--stdio', '--url', base], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    bridge.kill('SIGTERM');
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  const line = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge timed out')), 10_000);
    let buffer = '';
    bridge.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index >= 0) {
        clearTimeout(timer);
        resolve(buffer.slice(0, index));
      }
    });
    bridge.on('error', reject);
    bridge.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} })}\n`,
    );
  });

  const response = JSON.parse(line) as { id: number; result: { supportedVersions: string[] } };
  assert.equal(response.id, 1);
  assert.deepEqual(response.result.supportedVersions, ['2026-07-28']);
});

test('modern requests through the stdio bridge carry no session and share one execution session', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'repl-stdio-'));
  const assembly = await assemble({ root, log: () => undefined });
  await new Promise<void>((resolve) => assembly.server.listen(0, '127.0.0.1', resolve));
  const address = assembly.server.address();
  assert.ok(address !== null && typeof address === 'object');
  const base = `http://127.0.0.1:${(address as AddressInfo).port}/mcp`;

  const bridge = spawn(process.execPath, [INDEX, '--stdio', '--url', base], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(async () => {
    bridge.kill('SIGTERM');
    await assembly.close();
    await rm(root, { recursive: true, force: true });
  });

  const lines: string[] = [];
  let buffer = '';
  let wake: (() => void) | null = null;
  bridge.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let index = buffer.indexOf('\n');
    while (index >= 0) {
      lines.push(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
    wake?.();
  });
  const send = async (message: unknown): Promise<Record<string, unknown>> => {
    const before = lines.length;
    bridge.stdin.write(`${JSON.stringify(message)}\n`);
    const deadline = Date.now() + 15_000;
    while (lines.length === before) {
      if (Date.now() > deadline) throw new Error('bridge timed out');
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 200);
      });
    }
    return JSON.parse(lines[before] ?? '{}') as Record<string, unknown>;
  };
  const meta = { 'io.modelcontextprotocol/clientInfo': { name: 'bridge-test', version: '1' } };

  const discover = await send({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: meta } });
  assert.ok(discover['result'] !== undefined);
  for (const id of [2, 3]) {
    const call = await send({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'run_script', arguments: { code: 'return 1' }, _meta: meta },
    });
    assert.equal((call['result'] as { isError?: boolean }).isError, false);
  }

  // No transport session was ever issued, yet both calls landed in one execution session
  // owned by the loose-mode client key: the bridge needs no session header any more.
  const exec = assembly.gateway.sessions.list();
  assert.equal(exec.length, 1);
  assert.match(exec[0]?.mcpSessionId ?? '', /^ck_[0-9a-f]{32}$/);
});
