// -- ClaudeCode 2026-11-28 (security H1): record every accepted token (never the token); refuse
// typ=refresh and foreign audiences only when CONNECT_TOKEN_STRICT=on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { recordAcceptedToken, refusalReason, wouldRefuse, tokenFacts, PLATFORM_APP_ID } from './token-gate.js';

const CONNECT = 'c0000000-0000-4000-8000-0000000000c0';
const OTHER_APP = 'c0000000-0000-4000-8000-0000000000d0';
process.env.CONNECT_TRUST_APP_ID = CONNECT;
const req = (xff: string, ua = 'mcp-remote/0.1') => ({ headers: { 'x-forwarded-for': xff, 'user-agent': ua }, socket: { remoteAddress: '10.0.0.1' } }) as any;

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  try { fn(); } finally { console.log = orig; }
  return lines;
}

test('every accepted token leaves one line: app id, audience, typ, role, user agent, right-most address — never the token or email', () => {
  const claims = { app_id: CONNECT, aud: CONNECT, role: 'user', email: 'person@example.com', tenant_id: 'c0000000-0000-4000-8000-0000000000e0', sub: 'u1' };
  const lines = capture(() => recordAcceptedToken('mcp', claims, req('203.0.113.9, 198.51.100.7')));
  assert.equal(lines.length, 1);
  const l = JSON.parse(lines[0]);
  assert.deepEqual(
    { event: l.event, where: l.where, app_id: l.app_id, aud: l.aud, typ: l.typ, role: l.role, ua: l.ua, client_addr: l.client_addr, would_refuse: l.would_refuse },
    { event: 'connect_token_accepted', where: 'mcp', app_id: CONNECT, aud: [CONNECT], typ: null, role: 'user', ua: 'mcp-remote/0.1', client_addr: '198.51.100.7', would_refuse: null },
  );
  assert.ok(!lines[0].includes('person@example.com') && !lines[0].includes('u1"') && !lines[0].includes('0000000000e0'));
});

test('switch OFF (default): nothing is refused — behaviour unchanged', () => {
  delete process.env.CONNECT_TOKEN_STRICT;
  for (const c of [{ typ: 'refresh' }, { aud: OTHER_APP }, { aud: [CONNECT, OTHER_APP] }, {}]) assert.equal(refusalReason(c), null);
});

test('switch ON: typ=refresh and a foreign audience are refused; Platform, Connect and no-aud pass', () => {
  process.env.CONNECT_TOKEN_STRICT = 'on';
  try {
    assert.equal(refusalReason({ typ: 'refresh', aud: CONNECT }), 'refresh_token');
    assert.equal(refusalReason({ aud: OTHER_APP }), 'audience');
    assert.equal(refusalReason({ aud: [CONNECT, OTHER_APP] }), 'audience');
    assert.equal(refusalReason({ aud: [] }), 'audience');
    assert.equal(refusalReason({ aud: CONNECT }), null);
    assert.equal(refusalReason({ aud: PLATFORM_APP_ID.toUpperCase() }), null, 'case-insensitive');
    assert.equal(refusalReason({ app_id: 'agent-app' }), null, 'agent tokens carry no aud');
  } finally { delete process.env.CONNECT_TOKEN_STRICT; }
});

test('the log says what strict mode WOULD do, even with the switch off', () => {
  assert.equal(wouldRefuse({ typ: 'refresh' }), 'refresh_token');
  const l = JSON.parse(capture(() => recordAcceptedToken('registrations_api', { typ: 'refresh', app_id: PLATFORM_APP_ID }, req('198.51.100.8')))[0]);
  assert.equal(l.would_refuse, 'refresh_token');
  assert.equal(l.where, 'registrations_api');
  assert.equal(tokenFacts({ role: 'x\u0000y' }).role, 'xy', 'control characters stripped');
});

test('both /mcp routes and the registrations API run the gate', () => {
  const server = readFileSync(new URL('../server-http.ts', import.meta.url), 'utf8');
  assert.ok(server.includes("app.post('/mcp', cors(), express.json(), bearerAuth, tokenGate, handleMcpPost);"));
  assert.ok(server.includes('}, tokenGate, handleMcpPost);'), 'per-registration /mcp/r/:id');
  const reg = readFileSync(new URL('./registrations-api.ts', import.meta.url), 'utf8');
  assert.ok(reg.includes("recordAcceptedToken('registrations_api', claims, req);") && reg.includes('if (refusalReason(claims)) return undefined;'));
});
