/**
 * Map MCP skills (`io.modelcontextprotocol/skills`) to host catalog entries.
 * The spec requires per-origin namespacing, no silent shadowing of other
 * skills, and visible origin; so every name gets the server prefix, and two
 * entries of one server that share a name are told apart by their path. @module
 */
import type { Skill } from '@modelcontextprotocol/client/ext/skills';

/** One catalog entry: the host-visible name plus the MCP entry it loads. */
export interface CatalogSkill {
  /** Kebab-case host name, `<prefix>-<skill name>` (plus path segments when needed). */
  readonly name: string;
  readonly description: string;
  /** Host-assigned server label. */
  readonly server: string;
  readonly uri: string;
  readonly skill: Skill;
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_DESCRIPTION = 1024;

/**
 * Build the host name for one skill.
 * @param prefix - per-server kebab-case prefix.
 * @param parts - skill name, optionally preceded by distinguishing path segments.
 */
export function skillName(prefix: string, ...parts: string[]): string {
  const tail = parts.map(kebab).filter((p) => p !== '').join('-');
  return tail === '' ? '' : `${prefix}-${tail}`;
}

/**
 * Turn one server's listing into catalog entries. Entries with a name that
 * stays ambiguous, or that cannot become kebab-case, are dropped and reported.
 * @param server - host-assigned server label.
 * @param prefix - per-server kebab-case prefix.
 * @param skills - entries from `skills/list`.
 */
export function skillsToCatalog(server: string, prefix: string, skills: readonly Skill[]): { entries: CatalogSkill[]; dropped: { uri: string; reason: string }[] } {
  const groups = new Map<string, Skill[]>();
  for (const s of skills) {
    const name = String(s.frontmatter.name);
    groups.set(name, [...(groups.get(name) ?? []), s]);
  }
  const entries: CatalogSkill[] = [];
  const dropped: { uri: string; reason: string }[] = [];
  const used = new Set<string>();
  for (const [name, group] of groups) {
    for (const s of group) {
      const parts = group.length === 1 ? [name] : [...pathPrefix(s.uri), name];
      const hostName = skillName(prefix, ...parts);
      if (!KEBAB.test(hostName)) {
        dropped.push({ uri: s.uri, reason: `name "${name}" cannot be written as a kebab-case skill name` });
        continue;
      }
      if (used.has(hostName)) {
        dropped.push({ uri: s.uri, reason: `name "${hostName}" is still ambiguous after adding the path` });
        continue;
      }
      used.add(hostName);
      const description = String(s.frontmatter.description ?? '').trim();
      entries.push({
        name: hostName,
        description: `[MCP ${server}] ${description}`.slice(0, MAX_DESCRIPTION),
        server,
        uri: s.uri,
        skill: s,
      });
    }
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return { entries, dropped };
}

/** Path segments between the scheme and the skill name: `skill://acme/billing/refunds/SKILL.md` → `[acme, billing]`. */
function pathPrefix(uri: string): string[] {
  const withoutScheme = uri.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const segments = withoutScheme.split('/').filter((s) => s !== '');
  return segments.slice(0, -2);
}

function kebab(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
