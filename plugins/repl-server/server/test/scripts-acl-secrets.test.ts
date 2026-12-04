/** Shared script library (no creator check) and secret-warning behaviour for the saved-script library. */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { TestContext } from 'node:test';

import { openStateDb } from '../src/db/migrate.ts';
import type {
  CatalogSnapshot,
  ExecutionGateway,
  RequestIdentity,
  ScriptOutcome,
  TaskSnapshot,
} from '../src/ports.ts';
import { ScriptError, ScriptService } from '../src/scripts/service.ts';
import { callTool, type ToolCallContext } from '../src/tools/call.ts';
import type { CallToolResult } from '../src/tools/registry.ts';
import { McpTaskStore } from '../src/tasks/mcp-tasks.ts';

const NOW = Date.UTC(2026, 10, 24, 6, 0, 0);
const IDENTITY: RequestIdentity = {
  identity: 'bound',
  binding: 'cb_owner',
  client: 'test-client/1.0',
  mcp: 'mcp_owner',
};
const OTHER_IDENTITY: RequestIdentity = {
  identity: 'bound',
  binding: 'cb_other',
  client: 'other-client/1.0',
  mcp: 'mcp_other',
};
const GITHUB_TOKEN = 'ghp_' + 'A'.repeat(36);
const PASSWORD = 'pw-' + 'Z'.repeat(20);

class FakeGateway implements ExecutionGateway {
  runOutcome: ScriptOutcome = {
    content: '<repl-output eval="1" run="run_ok"><result>ok</result></repl-output>',
    isError: false,
    runId: 'run_ok',
  };

  async runScript(): Promise<ScriptOutcome> {
    return this.runOutcome;
  }

  async dispatchScript(): Promise<{ taskId: string; evalId: number; runId: string }> {
    return { taskId: 't_1', evalId: 2, runId: 'run_async' };
  }

  async waitTasks(): Promise<unknown> {
    return { ok: true, timedOut: false, events: [], pending: 0 };
  }

  async getTask(): Promise<TaskSnapshot | null> {
    return null;
  }

  async cancelTask(): Promise<boolean> {
    return true;
  }

  async destroyOwner(): Promise<void> {}
  async destroyTransport(): Promise<void> {}
}

interface Fixture {
  db: DatabaseSync;
  service: ScriptService;
  ctx: ToolCallContext;
  audits: Array<Record<string, unknown> & { event: string }>;
}

function fixture(t: TestContext, identity: RequestIdentity = IDENTITY): Fixture {
  const db = openStateDb(':memory:');
  t.after(() => db.close());
  const service = new ScriptService({ db, now: () => NOW });
  const audits: Array<Record<string, unknown> & { event: string }> = [];
  const catalog = {
    snapshot: (): CatalogSnapshot => ({ revision: 1, tools: [] }),
  };
  const ctx: ToolCallContext = {
    identity,
    gateway: new FakeGateway(),
    catalog,
    tasks: new McpTaskStore({ clock: { now: () => NOW } }),
    scripts: service,
    audit: (event) => audits.push(event),
  };
  return { db, service, ctx, audits };
}

function resultText(result: unknown): string {
  const call = result as CallToolResult;
  const block = call.content[0];
  assert.ok(block !== undefined && block.type === 'text');
  return block.text;
}

function errorCodeOf(error: unknown): string | undefined {
  return error instanceof ScriptError ? error.code : undefined;
}

function createDraft(
  f: Fixture,
  name: string,
  code = 'return args.x + 1;',
  owner = IDENTITY.binding as string,
): { scriptId: string; version: number } {
  return f.service.save(
    { createdBy: owner },
    {
      mode: 'parameterized',
      name,
      description: 'acl fixture',
      code,
      inputSchema: {
        type: 'object',
        properties: { x: { type: 'integer' } },
        required: ['x'],
        additionalProperties: false,
      },
    },
  );
}

test('any client may update a script created by another client', (t) => {
  const f = fixture(t);
  const saved = createDraft(f, 'shared');
  const other = { createdBy: OTHER_IDENTITY.binding as string };

  const metadata = f.service.save(other, { scriptId: saved.scriptId, description: 'edited by other' });
  assert.equal(metadata.version, 1);
  assert.equal(f.service.get(saved.scriptId)?.description, 'edited by other');

  const next = f.service.save(other, {
    scriptId: saved.scriptId,
    baseVersion: 1,
    code: 'return args.x + 2;',
    inputSchema: { type: 'object', properties: { x: { type: 'integer' } } },
  });
  assert.equal(next.version, 2);

  const admin = f.service.save({ createdBy: 'admin', isAdmin: true }, { scriptId: saved.scriptId, description: 'admin edit' });
  assert.equal(admin.version, 2);
  assert.equal(f.service.get(saved.scriptId)?.createdBy, IDENTITY.binding, 'the script creator never changes');
});

test('any client may test a draft; active versions stay global', (t) => {
  const f = fixture(t);
  const saved = createDraft(f, 'draft-shared');
  const input = { scriptId: saved.scriptId, scriptVersion: saved.version, args: { x: 1 } };

  for (const actor of [
    { createdBy: IDENTITY.binding as string },
    { createdBy: OTHER_IDENTITY.binding as string },
    { createdBy: 'admin', isAdmin: true },
  ]) {
    assert.equal(f.service.resolveExecution(input, { actor }).purpose, 'test');
  }
  assert.equal(f.service.resolveExecution(input).purpose, 'test', 'no actor is needed to test a draft');

  f.service.activate(saved.scriptId, saved.version, 'run_verified', {
    createdBy: OTHER_IDENTITY.binding as string,
  });
  const active = f.service.resolveExecution(
    { scriptId: saved.scriptId, args: { x: 2 } },
    { actor: { createdBy: IDENTITY.binding as string } },
  );
  assert.equal(active.purpose, 'run');
});

test('run_script lets another client test a draft by id and by name', async (t) => {
  const creatorFixture = fixture(t);
  const saved = createDraft(creatorFixture, 'tool-shared');

  const otherFixture = fixture(t, { ...OTHER_IDENTITY });
  otherFixture.ctx.scripts = creatorFixture.service;
  const byId = (await callTool(
    'run_script',
    { scriptId: saved.scriptId, scriptVersion: saved.version, args: { x: 1 } },
    otherFixture.ctx,
  )) as CallToolResult;
  assert.equal(byId.isError, false);

  const byName = (await callTool(
    'run_script',
    { scriptName: 'tool-shared', scriptVersion: saved.version, args: { x: 1 } },
    otherFixture.ctx,
  )) as CallToolResult;
  assert.equal(byName.isError, false);
});

test('another client can save, test and activate a script; versions record who saved them', async (t) => {
  const f = fixture(t);
  const saved = createDraft(f, 'shared-lifecycle');
  f.service.activate(saved.scriptId, saved.version, 'run_v1', { createdBy: IDENTITY.binding as string });

  // The other client saves version 2 through the tool, as an agent would.
  const otherFixture = fixture(t, { ...OTHER_IDENTITY });
  otherFixture.ctx.scripts = f.service;
  const saveResult = (await callTool(
    'save_script',
    {
      scriptName: 'shared-lifecycle',
      baseVersion: 1,
      code: 'return args.x + 10;',
      inputSchema: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'] },
    },
    otherFixture.ctx,
  )) as CallToolResult;
  assert.equal(saveResult.isError, false);
  assert.equal(otherFixture.audits.at(-1)?.['event'], 'script_saved');
  assert.equal(otherFixture.audits.at(-1)?.['ok'], true);

  // The other client tests the draft it saved, then activates it.
  const testRun = (await callTool(
    'run_script',
    { scriptName: 'shared-lifecycle', scriptVersion: 2, args: { x: 1 }, activateOnSuccess: true },
    otherFixture.ctx,
  )) as CallToolResult;
  assert.equal(testRun.isError, false);
  f.service.activate(saved.scriptId, 2, 'run_v2', { createdBy: OTHER_IDENTITY.binding as string });
  assert.equal(f.service.version(saved.scriptId, 2).status, 'active');
  assert.equal(f.service.version(saved.scriptId, 1).status, 'superseded');

  // Attribution stays distinguishable: the script keeps its creator, each version its saver.
  assert.equal(f.service.get(saved.scriptId)?.createdBy, IDENTITY.binding);
  assert.equal(f.service.version(saved.scriptId, 1).createdBy, IDENTITY.binding);
  assert.equal(f.service.version(saved.scriptId, 2).createdBy, OTHER_IDENTITY.binding);

  // A further version by the other client is attributed to it as well.
  const third = f.service.save(
    { createdBy: OTHER_IDENTITY.binding as string },
    { scriptId: saved.scriptId, baseVersion: 2, code: 'return args.x;', inputSchema: { type: 'object', properties: { x: { type: 'integer' } } } },
  );
  assert.equal(third.version, 3);
  assert.equal(f.service.version(saved.scriptId, 3).createdBy, OTHER_IDENTITY.binding);
});

test('save and save_script report secret warnings without blocking or rewriting code', async (t) => {
  const f = fixture(t);
  const code = `const value = '${GITHUB_TOKEN}';\nreturn args.x + 1;`;
  const saved = f.service.save(
    { createdBy: IDENTITY.binding as string },
    {
      mode: 'parameterized',
      name: 'secret-warning',
      description: 'contains a provider token',
      code,
      inputSchema: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          password: { type: 'string' },
        },
        required: ['x'],
        additionalProperties: false,
      },
      exampleArgs: { x: 1, password: PASSWORD },
    },
  );

  assert.equal(saved.status, 'draft', 'saving is never blocked');
  assert.deepEqual(
    saved.warnings.map((warning) => [warning.field, warning.kind, warning.count]).sort(),
    [
      ['code', 'provider_token', 1],
      ['exampleArgs', 'env_assignment', 1],
    ],
    'both the code and exampleArgs are scanned',
  );
  const stored = f.service.version(saved.scriptId, saved.version);
  assert.equal(stored.code, code, 'the stored code is not rewritten');

  const normal = f.service.save(
    { createdBy: IDENTITY.binding as string },
    {
      mode: 'parameterized',
      name: 'ordinary',
      description: 'nothing secret',
      code: 'return args.x + 1;',
      inputSchema: {
        type: 'object',
        properties: { x: { type: 'integer' } },
        required: ['x'],
        additionalProperties: false,
      },
      exampleArgs: { x: 3 },
    },
  );
  assert.deepEqual(normal.warnings, [], 'ordinary code raises no warning');

  const toolResult = (await callTool(
    'save_script',
    {
      mode: 'parameterized',
      name: 'secret-tool',
      description: 'saved through the tool',
      code: `const value = '${GITHUB_TOKEN}';\nreturn 1;`,
      inputSchema: { type: 'object', properties: {} },
    },
    f.ctx,
  )) as CallToolResult;
  assert.equal(toolResult.isError, false);
  const payload = JSON.parse(resultText(toolResult)) as {
    warnings: Array<{ field: string; kind: string; count: number }>;
  };
  assert.deepEqual(payload.warnings, [{ field: 'code', kind: 'provider_token', severity: 'high', count: 1 }]);
  const audit = f.audits.at(-1);
  assert.equal(audit?.['event'], 'script_saved');
  assert.deepEqual(audit?.['warnings'], payload.warnings);
});

test('any client may activate a draft created by another client', (t) => {
  const f = fixture(t);
  const saved = createDraft(f, 'activate-shared');
  f.service.activate(saved.scriptId, saved.version, 'run_x', {
    createdBy: OTHER_IDENTITY.binding as string,
  });
  assert.equal(f.service.version(saved.scriptId, saved.version).status, 'active');
  assert.equal(f.service.get(saved.scriptId)?.createdBy, IDENTITY.binding);
});
