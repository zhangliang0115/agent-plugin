import { test } from 'node:test';
import assert from 'node:assert/strict';

import { skillsToCatalog } from '../src/skills.ts';

const entry = (uri: string, name: string, description = 'd') => ({ uri, frontmatter: { name, description }, resources: 'dynamic' as const });

test('prefixes every skill with the server label and tags the origin in the description', () => {
  const { entries } = skillsToCatalog('repl', 'repl', [entry('skill://zl-repl-server/SKILL.md', 'zl-repl-server', 'Use the sandbox')]);
  assert.equal(entries[0]!.name, 'repl-zl-repl-server');
  assert.equal(entries[0]!.description, '[MCP repl] Use the sandbox');
  assert.equal(entries[0]!.uri, 'skill://zl-repl-server/SKILL.md');
});

test('disambiguates two skills of one server that share a name by their path', () => {
  const { entries, dropped } = skillsToCatalog('docs', 'docs', [
    entry('skill://acme/billing/refunds/SKILL.md', 'refunds'),
    entry('skill://acme/support/refunds/SKILL.md', 'refunds'),
  ]);
  assert.deepEqual(entries.map((e) => e.name), ['docs-acme-billing-refunds', 'docs-acme-support-refunds']);
  assert.deepEqual(dropped, []);
});

test('drops an entry whose name cannot become kebab-case', () => {
  const { entries, dropped } = skillsToCatalog('s', 's', [entry('skill://___/SKILL.md', '___')]);
  assert.equal(entries.length, 0);
  assert.equal(dropped.length, 1);
  assert.match(dropped[0]!.reason, /kebab-case/);
});
