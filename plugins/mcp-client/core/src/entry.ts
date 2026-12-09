/**
 * The part of the client core that does not load the MCP SDK: server entry
 * and auth validation, the mcp-manager conflict rule, and the `mcpClient`
 * service contract. Package subpath `@zhangliang0115/mcp-client-core/entry`. @module
 */
export { DEFAULT_TOOL_CALL_TIMEOUT_MS, MissingValueError, PROTOCOL_VERSION, SERVER_NAME_PATTERN, findManagerConflicts, normalizeEntry } from './server-entry.ts';
export type { Conflict, EntryDefaults, ManagerServer, ServerEntry, ServerEntryInput } from './server-entry.ts';
export { AUTH_TYPES, CREDENTIAL_REF_PATTERN, JWT_ALGORITHMS, authRefs, normalizeAuth } from './auth-rules.ts';
export type { AuthInput, AuthType, ServerAuth } from './auth-rules.ts';
export { CLIENT_SERVER_STATES, MCP_CLIENT_SERVICE, MCP_CLIENT_STATUS_EVENT, REDACTED_VALUE, redactValues, serverView } from './service.ts';
export type {
  ClientConflict, ClientProbeResult, ClientServerState, ClientServerView, EntryProblem, LiveFacts, McpClientService, ServerFacts,
} from './service.ts';
