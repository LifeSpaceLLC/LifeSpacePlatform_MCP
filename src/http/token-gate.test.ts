// -- ClaudeCode 2026-11-28 (security H1, review round 1): record (folded) every token Connect checks — never
// the token, email, user id or tenant; refuse refresh, purpose, foreign audience and (no audience) foreign
// app only when CONNECT_TOKEN_STRICT=on; a refused token is its own event. Address = req.ip (left-most).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateToken, refusalReason, wouldRefuse, tokenFacts, clientAddress, PLATFORM_APP_ID, __resetTokenLogForTests } from './token-gate.js';

const CONNECT = 'c0000000-0000-4000-8000-0000000000c0';
const OTHER_APP = 'c0000000-0000-4000-8000-0000000000d0';
process.env.CONNECT_TRUST_APP_ID = CONNECT;
const req = (ip: string, ua = 'mcp-remote/0.1') => ({ headers: { 'x-forwarded-for': `${ip}, 203.0.113.250`, 'user-agent': ua }, ip, socket: { remoteAddress: '10.0.0.1' } }) as any;

function capture(fn: () => void): any[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  try { fn(); } finally { console.log = orig; }
  return lines.map((l) => JSON.parse(l));
}
beforeEach(() => { __resetTokenLogForTests(); delete process.env.CONNECT_TOKEN_STRICT; });

test('address is req.ip (the left-most entry with trust proxy true), never the right-most', () => {
  assert.equal(clientAddress(req('198.51.100.7')), '198.51.100.7');
  assert.equal(clientAddress({ socket: { remoteAddress: '10.0.0.9' } } as any), '10.0.0.9');
});

test('one folded line per token kind per 10 minutes, with a running count — never the token, email, user id or tenant', () => {
  const claims = { app_id: CONNECT, aud: CONNECT, role: 'user', email: 'person@example.com', tenant_id: 'c0000000-0000-4000-8000-0000000000e0', sub: 'user-123' };
  const lines = capture(() => { for (let i = 0; i < 50; i += 1) gateToken('mcp', claims, req('198.51.100.7')); });
  assert.equal(lines.length, 1, 'folded');
  assert.equal(lines[0].event, 'connect_token_accepted');
  assert.equal(lines[0].count, 1, 'the first line of the window');
  assert.equal(lines[0].client_addr, '198.51.100.7');
  const raw = JSON.stringify(lines);
  for (const s of ['person@example.com', 'user-123', '0000000000e0']) assert.ok(!raw.includes(s), s);
  // a different kind gets its own first line
  const other = capture(() => gateToken('mcp', { ...claims, role: 'admin' }, req('198.51.100.7')));
  assert.equal(other.length, 1);
});

test('switch OFF (default): nothing is refused, and every kind is logged as accepted with what strict would do', () => {
  for (const c of [{ typ: 'refresh' }, { aud: OTHER_APP }, { purpose: 'x', app_id: CONNECT }, { app_id: OTHER_APP }]) {
    assert.equal(refusalReason(c), null);
    const l = capture(() => assert.equal(gateToken('mcp', c, req('198.51.100.8')), null));
    assert.equal(l[0].event, 'connect_token_accepted');
    assert.ok(l[0].would_refuse, JSON.stringify(c));
  }
});

test('switch ON: refresh, purpose, foreign/empty audience and (no audience) foreign app are refused — as a separate refused event', () => {
  process.env.CONNECT_TOKEN_STRICT = 'on';
  assert.equal(wouldRefuse({ typ: 'refresh', aud: CONNECT }), 'refresh_token');
  assert.equal(wouldRefuse({ purpose: 'spaces-home', aud: CONNECT }), 'purpose_token');
  assert.equal(wouldRefuse({ aud: OTHER_APP }), 'audience');
  assert.equal(wouldRefuse({ aud: [] }), 'audience');
  assert.equal(wouldRefuse({ app_id: OTHER_APP }), 'app_id', 'no audience: the app must be accepted');
  assert.equal(wouldRefuse({ aud: CONNECT }), null);
  assert.equal(wouldRefuse({ app_id: PLATFORM_APP_ID.toUpperCase() }), null, 'no-aud Platform token passes');
  const l = capture(() => assert.equal(gateToken('registrations_api', { typ: 'refresh', app_id: CONNECT }, req('198.51.100.9')), 'refresh_token'));
  assert.equal(l[0].event, 'connect_token_refused');
  assert.equal(l[0].reason, 'refresh_token');
});

test('control characters and U+2028/U+2029 are stripped', () => {
  assert.equal(tokenFacts({ role: 'x\u0000y\u2028z\u2029' }).role, 'xyz');
});

test('both /mcp routes and the registrations API run the gate', () => {
  const server = readFileSync(new URL('../server-http.ts', import.meta.url), 'utf8');
  assert.ok(server.includes("app.post('/mcp', cors(), express.json(), bearerAuth, tokenGate, handleMcpPost);"));
  assert.ok(server.includes('}, tokenGate, handleMcpPost);'));
  assert.ok(server.includes("app.set('trust proxy', true)"), 'trust proxy stays true');
  const reg = readFileSync(new URL('./registrations-api.ts', import.meta.url), 'utf8');
  assert.ok(reg.includes("if (gateToken('registrations_api', claims, req)) return undefined;"));
});
