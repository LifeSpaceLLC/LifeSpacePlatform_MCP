// -- ClaudeCode 2026-11-28 (H1/H2 review follow-ups): the folded token log writes a pending count when the window
// ends even if no token of that kind follows; the registrations log shares token-gate's cleaner.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateToken, clipForLog, PLATFORM_APP_ID, TOKEN_LOG_FOLD_MS, __resetTokenLogForTests, __setTokenLogClockForTests, __flushTokenLogForTests } from './token-gate.js';

let now = 1_800_000_000_000;
beforeEach(() => { now = 1_800_000_000_000; __resetTokenLogForTests(); __setTokenLogClockForTests(() => now); delete process.env.CONNECT_TOKEN_STRICT; });
after(() => { __setTokenLogClockForTests(null); });

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: unknown) => { lines.push(String(m)); };
  try { fn(); } finally { console.log = orig; }
  return lines;
}
const req = { headers: { 'user-agent': 'curl/8.7.1' }, ip: '198.51.100.20', socket: {} } as any;
const claims = { app_id: PLATFORM_APP_ID, role: 'admin', tenant_id: 't' };

test('a burst then silence: the pending count is written when the window ends, with no later token', () => {
  const lines = capture(() => {
    for (let i = 0; i < 5; i++) gateToken('mcp', claims, req); // first line written, 4 pending
    __flushTokenLogForTests(); // inside the window: nothing yet
    now += TOKEN_LOG_FOLD_MS; // the window ends; no further token arrives
    __flushTokenLogForTests();
    __flushTokenLogForTests(); // nothing pending any more: no second line
  });
  const acc = lines.map((l) => JSON.parse(l)).filter((l) => l.event === 'connect_token_accepted');
  assert.equal(acc.length, 2);
  assert.equal(acc[0].count, 1);
  assert.equal(acc[1].count, 4, 'the four folded tokens are written');
  assert.equal(acc[1].client_addr, '198.51.100.20');
});

test('the timer is set up unref\'d at the fold window', () => {
  const src = readFileSync(new URL('./token-gate.ts', import.meta.url), 'utf8');
  assert.match(src, /setInterval\(flushPendingCounts, TOKEN_LOG_FOLD_MS\); tokenLogTimer\.unref\?\.\(\)/);
  assert.ok(!/right-most/.test(src), 'no stale right-most wording');
});

test('registrations-api uses the same cleaner, which strips U+2028 / U+2029 too', () => {
  const ls = String.fromCharCode(0x2028), ps = String.fromCharCode(0x2029), nul = String.fromCharCode(0);
  assert.equal(clipForLog('a' + ls + 'b' + ps + 'c' + nul + 'd', 120), 'abcd');
  const src = readFileSync(new URL('./registrations-api.ts', import.meta.url), 'utf8');
  assert.match(src, /const clipLog = \(v: unknown, n = 120\): string \| null => clipForLog\(v, n\);/);
});
