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
