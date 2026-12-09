import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpConnection, scrubEnv } from '../src/index.ts';
import type { ToolCallResult } from '../src/index.ts';
import { normalizeEntry } from '../src/server-entry.ts';

const SERVER = fileURLToPath(new URL('./fixture/stdio-server.ts', import.meta.url));

interface Info {
  cwd: string;
  argv: string[];
  pid: number;
  env: Record<string, string | null>;
}

function infoOf(result: ToolCallResult): Info {
  return JSON.parse((result.content[0] as { text: string }).text) as Info;
}

function never(): AbortSignal {
  return new AbortController().signal;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

function setup(): { entry: ReturnType<typeof normalizeEntry>; cwd: string; envValue: string; parentRef: string; logs: string[]; connect: (onClosed?: () => void) => McpConnection; cleanup: () => void } {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'mcpc-stdio-')));
  const envValue = `env-${randomBytes(12).toString('hex')}`;
  const parentRef = `MCPC_PARENT_TOKEN_${randomBytes(3).toString('hex').toUpperCase()}`;
  const entry = normalizeEntry('st', {
    transport: 'stdio',
    command: process.execPath,
    args: [SERVER, '--flag', 'two words'],
    env: { MCPC_FIXTURE_SECRET: envValue, MCPC_FIXTURE_STDERR: envValue },
    cwd,
    toolCallTimeoutMs: 5000,
  });
  const logs: string[] = [];
  const connect = (onClosed?: () => void): McpConnection => new McpConnection({
    name: 'st',
    entry,
    clientInfo: { name: 'mcp-client-test', version: '0.0.0' },
    logger: { debug: (m) => logs.push(m), info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    baseEnv: scrubEnv(process.env),
    ...(onClosed === undefined ? {} : { onClosed }),
  });
  return { entry, cwd, envValue, parentRef, logs, connect, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

test('stdio: negotiates 2026-07-28, lists and calls tools with the configured command, args, env and cwd', async () => {
  const s = setup();
  process.env[s.parentRef] = 'parent-value';
  const c = s.connect();
  try {
    await c.connect();
    assert.equal(c.protocolVersion, '2026-07-28');
    assert.equal(c.era, 'modern');
    assert.deepEqual(c.serverInfo, { name: 'stdio-fixture', version: '1.0.0' });
    assert.deepEqual((await c.listTools()).tools.map((t) => t.name), ['echo', 'info', 'crash']);
    assert.deepEqual(await c.callTool('echo', { text: 'hi' }, { signal: never() }), { content: [{ type: 'text', text: 'echo:hi' }] });
    const info = infoOf(await c.callTool('info', { names: ['MCPC_FIXTURE_SECRET', s.parentRef, 'PATH'] }, { signal: never() }));
    assert.equal(realpathSync(info.cwd), s.cwd);
    assert.deepEqual(info.argv, ['--flag', 'two words']);
    assert.equal(info.env.MCPC_FIXTURE_SECRET, s.envValue);
    assert.equal(info.env[s.parentRef], null, 'credential-shaped parent variable must not reach the child');
    assert.equal(typeof info.env.PATH, 'string');
  } finally {
    delete process.env[s.parentRef];
    await c.close();
    s.cleanup();
  }
  assert.equal(s.logs.join('\n').includes(s.envValue), false, 'env value or child stderr leaked into the log');
});

test('stdio: close stops the child; a crashed child reports onClosed and a new connection works', async () => {
  const s = setup();
  let closed = 0;
  const first = s.connect(() => { closed += 1; });
  try {
    await first.connect();
    const pid = infoOf(await first.callTool('info', {}, { signal: never() })).pid;
    await assert.rejects(first.callTool('crash', {}, { signal: never() }));
    await waitFor(() => closed === 1 && !alive(pid));
  } finally {
    await first.close();
  }
  const second = s.connect();
  let pid = 0;
  try {
    await second.connect();
    assert.deepEqual(await second.callTool('echo', { text: 'again' }, { signal: never() }), { content: [{ type: 'text', text: 'echo:again' }] });
    pid = infoOf(await second.callTool('info', {}, { signal: never() })).pid;
    assert.equal(alive(pid), true);
  } finally {
    await second.close();
    s.cleanup();
  }
  await waitFor(() => !alive(pid));
  assert.equal(s.logs.join('\n').includes(s.envValue), false);
});

test('stdio: a command that cannot start fails connect without the env in the error or the log', async () => {
  const value = `env-${randomBytes(12).toString('hex')}`;
  const logs: string[] = [];
  const c = new McpConnection({
    name: 'bad',
    entry: normalizeEntry('bad', { transport: 'stdio', command: '/nonexistent/mcp-server', env: { MCPC_FIXTURE_SECRET: value } }),
    clientInfo: { name: 't', version: '0' },
    logger: { warn: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  const error = await c.connect().then(() => undefined, (e: unknown) => e as Error);
  await c.close();
  assert.ok(error instanceof Error);
  assert.equal(`${error.message}\n${String(error.stack)}\n${logs.join('\n')}`.includes(value), false);
});
