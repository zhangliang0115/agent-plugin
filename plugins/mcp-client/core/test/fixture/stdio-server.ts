/**
 * Stdio MCP server for contract tests, run as a child process. It speaks the
 * 2026-07-28 wire over newline-delimited JSON-RPC: `server/discover`,
 * `tools/list`, `tools/call`. Tools:
 * - `echo` returns its `text` argument;
 * - `info` returns the child's cwd, argv, pid and the environment variables
 *   named in its `names` argument (`null` when unset);
 * - `crash` exits the process without answering.
 * At start it writes the value of `MCPC_FIXTURE_STDERR` to stderr, so a test
 * can check stderr never reaches the host log. @module
 */
import { createInterface } from 'node:readline';

if (process.env.MCPC_FIXTURE_STDERR !== undefined) process.stderr.write(`fixture stderr: ${process.env.MCPC_FIXTURE_STDERR}\n`);

const tools = [
  { name: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'info', inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } } } } },
  { name: 'crash', inputSchema: { type: 'object' } },
];

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function text(value: string): Record<string, unknown> {
  return { resultType: 'complete', content: [{ type: 'text', text: value }] };
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  const message = JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, any> };
  if (message.id === undefined || typeof message.method !== 'string') return;
  const reply = (result: unknown): void => send({ jsonrpc: '2.0', id: message.id, result });
  switch (message.method) {
    case 'server/discover':
      reply({
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'stdio-fixture', version: '1.0.0' } },
        ttlMs: 0,
        cacheScope: 'private',
      });
      return;
    case 'tools/list':
      reply({ resultType: 'complete', tools, ttlMs: 0, cacheScope: 'private' });
      return;
    case 'tools/call': {
      const name = message.params?.name;
      const args = (message.params?.arguments ?? {}) as Record<string, any>;
      if (name === 'echo') return reply(text(`echo:${String(args.text)}`));
      if (name === 'info') {
        const env: Record<string, string | null> = {};
        for (const n of (args.names ?? []) as string[]) env[n] = process.env[n] ?? null;
        return reply(text(JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), pid: process.pid, env })));
      }
      if (name === 'crash') process.exit(3);
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `unknown tool ${String(name)}` } });
      return;
    }
    default:
      send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
});
lines.on('close', () => process.exit(0));
