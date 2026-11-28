// -- ClaudeCode 2026-11-28 (security G2): the renewal-failure alert has no built-in recipient.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renewalAlertRecipient } from './token-renewal.js';

test('LSP_RENEWAL_ALERT_EMAIL set → that address, whatever the token says', () => {
  assert.equal(renewalAlertRecipient('ops@example.com', 'person@example.com'), 'ops@example.com');
  assert.equal(renewalAlertRecipient('  ops@example.com ', undefined), 'ops@example.com');
});

test('unset → the token\'s own email when it names a person', () => {
  assert.equal(renewalAlertRecipient(undefined, 'person@example.com'), 'person@example.com');
  assert.equal(renewalAlertRecipient('', 'person@example.com'), 'person@example.com');
});

test('unset and no usable email → no alert (missing, malformed, machine identity)', () => {
  for (const email of [undefined, null, '', 'not-an-email', 'agent-123@agents.internal', 'Agent@Agents.Internal', 42]) {
    assert.equal(renewalAlertRecipient(undefined, email), null, String(email));
  }
});

test('no hard-coded recipient is left in the source', () => {
  const src = readFileSync(new URL('./token-renewal.ts', import.meta.url), 'utf8');
  assert.ok(!/@coachsimple\.net/i.test(src));
  assert.ok(!/LSP_RENEWAL_ALERT_EMAIL\s*\?\?\s*'/.test(src), 'no default after the env var');
});

// -- ClaudeCode 2026-11-28 (G2 review): any .internal address is a machine; skips are counted on disk.
test('any address ending in .internal is never a person (service, mint and agent identities)', () => {
  for (const email of ['dispatch@service.internal', 'mint-abc123@service.internal', 'x@agents.internal', 'Y@Anything.Internal']) {
    assert.equal(renewalAlertRecipient(undefined, email), null, email);
  }
  assert.equal(renewalAlertRecipient(undefined, 'person@internal.example.com'), 'person@internal.example.com', 'only the ending counts');
});

test('a skipped alert is counted in the ~/.lsp cooldown file', async () => {
  const { mkdtempSync, readFileSync: rf } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'lsp-skip-'));
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const { noteSkippedAlert } = await import('./token-renewal.js');
    noteSkippedAlert('/x/.mcp.json');
    noteSkippedAlert('/x/.mcp.json');
    const state = JSON.parse(rf(join(home, '.lsp', 'token-renewal-alerts.json'), 'utf8')) as Record<string, string>;
    const counts = Object.entries(state).filter(([k]) => k.startsWith('skipped:')).map(([, v]) => v);
    assert.deepEqual(counts, ['2']);
    assert.ok(Object.keys(state).some((k) => k.startsWith('skipped_last:')));
  } finally {
    process.env.HOME = prevHome;
  }
});
