/**
 * Model-facing tool names. Uses the same algorithm as DSH's built-in
 * `dsh-mcp-client` (`publicToolName`, 0.2.2-rc.5 `src/tools.ts`) so that a
 * server moved from the built-in client to this plugin keeps its tool names,
 * session history and permission rules. @module
 */
import { createHash } from 'node:crypto';

const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_LENGTH = 12;

/**
 * Build `mcp__<server>__<tool>`; when characters are replaced or the name is
 * cut to 64 characters, append 12 hex characters of the identity hash.
 * @param serverName - configured server key.
 * @param rawName - the tool name as the server lists it.
 */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, '_');
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized;
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}
