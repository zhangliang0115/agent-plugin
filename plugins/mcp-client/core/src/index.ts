/** Host-independent MCP 2026-07-28 client. @module */
export { McpConnection, TASKS_EXTENSION_ID, SKILLS_EXTENSION_ID, describe } from './connection.ts';
export type { CallOptions, ConnectionOptions, ListedTool, ListenFilter, Logger, ToolCallResult, ToolEvent, ToolList } from './connection.ts';
export { ACTION_QUESTION_ID, answersToElicitResult, elicitationToQuestions } from './elicitation.ts';
export type { ElicitRequestParams, ElicitResult, PrimitiveSchema, Question, QuestionAnswer, QuestionOption } from './elicitation.ts';
export { DEFAULT_TOOL_CALL_TIMEOUT_MS, MissingValueError, PROTOCOL_VERSION, SERVER_NAME_PATTERN, findManagerConflicts, normalizeEntry } from './server-entry.ts';
export type { Conflict, EntryDefaults, ManagerServer, ServerEntry, ServerEntryInput } from './server-entry.ts';
export { publicToolName } from './tool-name.ts';
export { skillName, skillsToCatalog } from './skills.ts';
export type { CatalogSkill } from './skills.ts';
export { scrubEnv } from './env.ts';
export { AUTH_TYPES, CREDENTIAL_REF_PATTERN, JWT_ALGORITHMS, REDACTED, Redactor, authRefs, credentialRejection, normalizeAuth } from './auth.ts';
export type { AuthInput, AuthType, SecretResolver, ServerAuth } from './auth.ts';
export { CLIENT_SERVER_STATES, MCP_CLIENT_SERVICE, MCP_CLIENT_STATUS_EVENT, REDACTED_VALUE, redactValues, serverView } from './service.ts';
export type {
  ClientConflict, ClientProbeResult, ClientServerState, ClientServerView, EntryProblem, LiveFacts, McpClientService, ServerFacts,
} from './service.ts';
