/**
 * The `mcpTools` remote: one stream that carries every MCP server of both sources (mcp-manager and
 * mcp-client) with its live status and its tools (name and description), plus restart and probe of
 * an mcp-client server. The host half serves it, the browser half mounts it. DSH generates
 * this kind of descriptor from decorated services; this one is written by hand because the
 * generator is not part of the runtime. Both halves import this file. @module
 */
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import { z } from 'zod';

/** npm name of this package; the Typert registry matches descriptors to it. */
export const REMOTE_PACKAGE = '@zhangliang0115/mcp-ui';
/** Remote namespace, which is also the Cordis service the host provides. */
export const REMOTE_NAMESPACE = 'mcpTools';

const TypeSymbol = `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/watch:result`;
const symbol = (method: string, part: string): string => `${REMOTE_PACKAGE}#${REMOTE_NAMESPACE}/${method}:${part}`;

const toolSchema = z.object({
  name: z.string(),
  rawName: z.string(),
  description: z.string(),
  descriptionTruncated: z.boolean(),
});

const statusSchema = z.object({
  state: z.string(),
  toolCount: z.number().optional(),
  attempt: z.number().optional(),
  reason: z.string().optional(),
  lastError: z.string().optional(),
});

const clientSchema = z.object({
  transport: z.enum(['stdio', 'streamable-http']).optional(),
  enabled: z.boolean(),
  protocolVersion: z.string().optional(),
  skillCount: z.number().optional(),
  conflict: z.object({ server: z.string(), kind: z.enum(['name', 'endpoint']) }).optional(),
});

const serverSchema = z.object({
  source: z.enum(['mcp-manager', 'mcp-client']),
  name: z.string(),
  configured: z.boolean(),
  status: statusSchema,
  tools: z.array(toolSchema),
  truncated: z.boolean(),
  client: clientSchema.optional(),
});

const resultSchema = z.array(serverSchema);

let cachedResult: z.ZodType | undefined;
const createResult = (): z.ZodType => (cachedResult ??= resultSchema);

const jsonSchema = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: ['mcp-manager', 'mcp-client'] },
      name: { type: 'string' },
      configured: { type: 'boolean' },
      status: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          toolCount: { type: 'number' },
          attempt: { type: 'number' },
          reason: { type: 'string' },
          lastError: { type: 'string' },
        },
        required: ['state'],
      },
      tools: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            rawName: { type: 'string' },
            description: { type: 'string' },
            descriptionTruncated: { type: 'boolean' },
          },
          required: ['name', 'rawName', 'description', 'descriptionTruncated'],
        },
      },
      truncated: { type: 'boolean' },
      client: {
        type: 'object',
        properties: {
          transport: { type: 'string', enum: ['stdio', 'streamable-http'] },
          enabled: { type: 'boolean' },
          protocolVersion: { type: 'string' },
          skillCount: { type: 'number' },
          conflict: {
            type: 'object',
            properties: { server: { type: 'string' }, kind: { type: 'string', enum: ['name', 'endpoint'] } },
            required: ['server', 'kind'],
          },
        },
        required: ['enabled'],
      },
    },
    required: ['source', 'name', 'configured', 'status', 'tools', 'truncated'],
  },
};

let cachedName: z.ZodType | undefined;
const createName = (): z.ZodType => (cachedName ??= z.string());

/** The `name` parameter of the two mcp-client methods. */
function nameParameter(method: string) {
  const codec = { mode: 'strict' as const, typeSymbol: symbol(method, 'name'), create: createName, jsonSchema: { type: 'string' } };
  return { name: 'name', description: 'the mcp-client server key.', source: 'json' as const, codec, strictCodec: codec };
}

let cachedRestart: z.ZodType | undefined;
const restartResult = (): z.ZodType => (cachedRestart ??= z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), message: z.string() }),
]));
const restartJson = {
  type: 'object',
  properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
  required: ['ok'],
};

let cachedProbe: z.ZodType | undefined;
const probeResult = (): z.ZodType => (cachedProbe ??= z.union([
  z.object({ ok: z.literal(true), protocolVersion: z.string().optional(), tools: z.array(z.string()), skillCount: z.number().optional() }),
  z.object({ ok: z.literal(false), message: z.string() }),
]));
const probeJson = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    protocolVersion: { type: 'string' },
    tools: { type: 'array', items: { type: 'string' } },
    skillCount: { type: 'number' },
    message: { type: 'string' },
  },
  required: ['ok'],
};

/** Lazy remote info for both halves; nothing is registered or sent until it is mounted. */
export const mcpToolsRemote = createTypertRemoteInfo({
  package: REMOTE_PACKAGE,
  methods: {
    'mcpTools/watch': {
      service: REMOTE_NAMESPACE,
      description: 'Stream every MCP server with its live status and tools: the current list on subscription, then the complete list again after each status or tool change.',
      mode: 'stream',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: TypeSymbol,
        create: createResult,
        description: 'coalesced server lists until the subscriber or the host stops.',
        jsonSchema,
      },
    },
    'mcpTools/restartClient': {
      service: REMOTE_NAMESPACE,
      description: 'Reconnect one mcp-client server with a fresh retry budget. A server that is not running, or a missing mcp-client plugin, is reported as { ok: false, message }.',
      invocation: { kind: 'direct' },
      parameters: [nameParameter('restartClient')],
      result: { mode: 'strict', typeSymbol: symbol('restartClient', 'result'), create: restartResult, jsonSchema: restartJson },
    },
    'mcpTools/probeClient': {
      service: REMOTE_NAMESPACE,
      description: 'Open a separate connection to one mcp-client server with its current entry, list its tools and skills, and close it. Nothing is registered.',
      invocation: { kind: 'direct' },
      parameters: [nameParameter('probeClient')],
      result: { mode: 'strict', typeSymbol: symbol('probeClient', 'result'), create: probeResult, jsonSchema: probeJson },
    },
  },
}, z);
