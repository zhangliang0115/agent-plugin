import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  KEEP_SECRET,
  clientDraftToForm,
  clientEntryOps,
  clientServerChangeOps,
  draftFromClientEntry,
  emptyClientDraft,
  readClientNamespace,
  type ClientStoredEntry,
} from '../src/client-entry.ts';

const stored: ClientStoredEntry = {
  name: 'repl',
  value: { transport: 'streamable-http', url: 'http://localhost:8787/mcp', enabled: true, toolCallTimeoutMs: 120000, auth: {} },
  secrets: { headers: { Authorization: true }, env: {} },
};

test('reads the redacted mcp-client namespace: entries without values, and which secret keys are set', () => {
  const ns = readClientNamespace({
    ns: 'mcp-client',
    revision: 4,
    value: { servers: { repl: { transport: 'streamable-http', url: 'http://localhost:8787/mcp', enabled: true } } },
    secrets: [{ path: ['servers', 'repl', 'headers', 'Authorization'], set: true }, { path: ['servers', 'repl', 'headers', 'X-Missing'], set: false }],
  });
  assert.equal(ns.revision, 4);
  assert.deepEqual(ns.entries.repl?.secrets.headers, { Authorization: true, 'X-Missing': false });
  assert.equal('headers' in (ns.entries.repl?.value ?? {}), false);
});

test('editing shows each hidden value as the keep marker, never a value', () => {
  const draft = draftFromClientEntry(stored);
  assert.equal(draft.headersText, `Authorization=${KEEP_SECRET}`);
  assert.equal(draft.toolCallText, '120000');
  assert.equal(draft.authType, 'none');
});

test('an edit that leaves the hidden header alone sends no op for it', () => {
  const draft = { ...draftFromClientEntry(stored), url: 'http://localhost:9999/mcp' };
  const parsed = clientDraftToForm(draft, { isNew: false, existing: ['repl'], stored });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const ops = clientEntryOps(parsed.form, stored);
  assert.deepEqual(ops, [{ op: 'set', path: ['servers', 'repl', 'url'], value: 'http://localhost:9999/mcp' }]);
});

test('a replaced value written as ${env:NAME} is stored as an environment expression, not as text', () => {
  const draft = { ...draftFromClientEntry(stored), headersText: 'Authorization=${env:REPL_TOKEN}\nX-Trace=on' };
  const parsed = clientDraftToForm(draft, { isNew: false, existing: ['repl'], stored });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(clientEntryOps(parsed.form, stored), [
    { op: 'set', path: ['servers', 'repl', 'headers', 'Authorization'], value: { __jsExpr: 'process.env.REPL_TOKEN' } },
    { op: 'set', path: ['servers', 'repl', 'headers', 'X-Trace'], value: 'on' },
  ]);
});

test('a removed hidden key is unset; switching transport unsets the other transport fields', () => {
  const draft = { ...draftFromClientEntry(stored), transport: 'stdio' as const, url: '', headersText: '', command: 'node', argsText: 'server.js' };
  const parsed = clientDraftToForm(draft, { isNew: false, existing: ['repl'], stored });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(clientEntryOps(parsed.form, stored), [
    { op: 'set', path: ['servers', 'repl', 'transport'], value: 'stdio' },
    { op: 'set', path: ['servers', 'repl', 'command'], value: 'node' },
    { op: 'unset', path: ['servers', 'repl', 'url'] },
    { op: 'set', path: ['servers', 'repl', 'args'], value: ['server.js'] },
    { op: 'unset', path: ['servers', 'repl', 'headers', 'Authorization'] },
  ]);
});

test('a new server is written whole; the keep marker is refused because there is nothing to keep', () => {
  const draft = { ...emptyClientDraft(), name: 'fx', transport: 'streamable-http' as const, url: 'https://mcp.example.com/mcp', headersText: 'A=${env:FX_TOKEN}', listen: 'off' as const };
  const parsed = clientDraftToForm(draft, { isNew: true, existing: [] });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(clientEntryOps(parsed.form, undefined), [{
    op: 'set',
    path: ['servers', 'fx'],
    value: { transport: 'streamable-http', url: 'https://mcp.example.com/mcp', enabled: true, headers: { A: { __jsExpr: 'process.env.FX_TOKEN' } }, listen: false },
  }]);
  const kept = clientDraftToForm({ ...draft, headersText: `A=${KEEP_SECRET}` }, { isNew: true, existing: [] });
  assert.equal(kept.ok, false);
  if (!kept.ok) assert.match(kept.errors.join('\n'), /A.*没有已保存的值/);
});

test('validation uses the mcp-client rules and the page rules, and reports every problem at once', () => {
  const parsed = clientDraftToForm({ ...emptyClientDraft(), name: 'a__b', transport: 'streamable-http', url: 'not a url', toolCallText: 'x', headersText: 'A=${env:1bad}' }, { isNew: true, existing: [] });
  assert.equal(parsed.ok, false);
  if (parsed.ok) return;
  const text = parsed.errors.join('\n');
  assert.match(text, /双下划线/);
  assert.match(text, /工具调用超时/);
  assert.match(text, /环境变量名/);
  const url = clientDraftToForm({ ...emptyClientDraft(), name: 'ab', transport: 'streamable-http', url: 'not a url' }, { isNew: true, existing: [] });
  assert.equal(url.ok, false);
  if (!url.ok) assert.match(url.errors.join('\n'), /servers\.ab\.url: not a valid URL/);
  const dup = clientDraftToForm({ ...emptyClientDraft(), name: 'ab', command: 'node' }, { isNew: true, existing: ['ab'] });
  assert.equal(dup.ok, false);
});

test('auth takes credential names only; a pasted secret or a field of another type is refused', () => {
  const base = { ...emptyClientDraft(), name: 'oa', transport: 'streamable-http' as const, url: 'https://mcp.example.com/mcp', clientId: 'cli', issuer: 'https://auth.example.com' };
  const ok = clientDraftToForm({ ...base, authType: 'client-credentials', clientSecretRef: 'OA_SECRET' }, { isNew: true, existing: [] });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.deepEqual((clientEntryOps(ok.form, undefined)[0]?.value as Record<string, unknown>).auth, { type: 'client-credentials', clientId: 'cli', issuer: 'https://auth.example.com', clientSecretRef: 'OA_SECRET' });
  }
  const pasted = clientDraftToForm({ ...base, authType: 'client-credentials', clientSecretRef: 'sk-live abc/def' }, { isNew: true, existing: [] });
  assert.equal(pasted.ok, false);
  if (!pasted.ok) assert.match(pasted.errors.join('\n'), /not the secret itself/);
  const jwt = clientDraftToForm({ ...base, authType: 'private-key-jwt', privateKeyRef: 'KEY', algorithm: 'ES256', clientSecretRef: 'LEFTOVER' }, { isNew: true, existing: [] });
  assert.equal(jwt.ok, true, 'fields of other auth types in the draft are dropped, not sent');
  const withHeader = clientDraftToForm({ ...base, authType: 'static-jwt', assertionRef: 'AS', headersText: 'Authorization=${env:T}' }, { isNew: true, existing: [] });
  assert.equal(withHeader.ok, false);
});

test('removing auth unsets it; enable and remove are single ops', () => {
  const withAuth: ClientStoredEntry = { ...stored, value: { ...stored.value, auth: { type: 'static-jwt', clientId: 'c', issuer: 'https://a.example.com', assertionRef: 'AS' } }, secrets: { headers: {}, env: {} } };
  const draft = draftFromClientEntry(withAuth);
  assert.equal(draft.authType, 'static-jwt');
  const parsed = clientDraftToForm({ ...draft, authType: 'none' }, { isNew: false, existing: ['repl'], stored: withAuth });
  assert.equal(parsed.ok, true);
  if (parsed.ok) assert.deepEqual(clientEntryOps(parsed.form, withAuth), [{ op: 'unset', path: ['servers', 'repl', 'auth'] }]);
  assert.deepEqual(clientServerChangeOps({ kind: 'enabled', name: 'repl', enabled: false }), [{ op: 'set', path: ['servers', 'repl', 'enabled'], value: false }]);
  assert.deepEqual(clientServerChangeOps({ kind: 'remove', name: 'repl' }), [{ op: 'unset', path: ['servers', 'repl'] }]);
});
