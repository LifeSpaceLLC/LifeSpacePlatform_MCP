// ClaudeCode 2026-12-14 — Reconnect: a revoked/expired registration turned back on with one
// sign-in, only by its intended person when they are an admin of its tenant (or above it), never
// after a hard revoke; one fixed refusal page; one audit line per attempt. Plus: every revoke
// records who and why, shown in the admin list only. No database, no Trust, no Google: the data
// seams are stubbed and Trust's /auth/exchange is answered by a stub fetch.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import express from 'express';

process.env.CONNECT_BASE_URL = 'https://connect.example';
process.env.TRUST_BASE_URL = 'https://trust.example';
process.env.CONNECT_TRUST_APP_ID = 'c0000000-0000-4000-8000-00000000c0a1';
process.env.DATABASE_URL ??= 'postgres://offline/none';
const trust = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.TRUST_JWT_PUBLIC_KEY = trust.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const { ConnectOAuthProvider } = await import('./oauth-provider.js');
const { MemoryTxnStore, setTxnStore } = await import('./txn-store.js');
const { setMembershipResolver, holdsAdminOn } = await import('./memberships.js');
const { setReconnectStore, attemptReconnect, renderReconnectPage, renderReconnectRefused } = await import('./reconnect.js');
const { mountRegistrationsApi } = await import('./registrations-api.js');
type Rec = NonNullable<Awaited<ReturnType<typeof import('./registrations.js').getReconnectRecord>>>;
type SeatRow = import('./memberships.js').SeatRow;

// ROOT ─ PARENT ─ CHILD (the registration's tenant); OTHER elsewhere.
const ROOT = 'a0000000-0000-4000-8000-000000000000';
const PARENT = 'a0000000-0000-4000-8000-000000000001';
const CHILD = 'a0000000-0000-4000-8000-000000000002';
const OTHER = 'a0000000-0000-4000-8000-000000000004';
const REG = '22222222-2222-4222-8222-222222222222';
const OWNER = 'owner@example.com';
const TENANT_NAME = 'Child Co';

let rec: Rec | undefined;
let rows: SeatRow[];
let revived: string[];
let throwOnLoad = false;

function reset(over: Partial<Rec> = {}, seat: SeatRow[] = [{ email: OWNER, role: 'admin', tenantId: CHILD }]) {
  rec = {
    registrationId: REG, tenantId: CHILD, intendedEmail: OWNER,
    revokedAt: '2026-12-01T00:00:00.000Z', expiresAt: null, blockReconnect: false, ...over,
  };
  rows = seat;
  revived = [];
  throwOnLoad = false;
}

setReconnectStore({
  load: async (id) => { if (throwOnLoad) throw new Error('db down'); return rec && id === rec.registrationId ? rec : undefined; },
  seatRows: async (email) => rows.filter((r) => r.email.toLowerCase() === email.toLowerCase() || r.email === `*@${email.split('@')[1]}`),
  ancestors: async (t) => (t === CHILD ? new Set([PARENT, ROOT]) : t === PARENT ? new Set([ROOT]) : new Set()),
  revive: async (id) => { if (rec?.blockReconnect) return false; revived.push(id); return true; },
});
setMembershipResolver(async () => []);
const store = new MemoryTxnStore();
setTxnStore(store);

// Trust's /auth/exchange: the sso_code IS the signed-in address in these tests.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  if (String(url) === 'https://trust.example/auth/exchange') {
    const { code } = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ user: { email: code, role: 'admin', tenant_id: CHILD } }), { status: 200 });
  }
  return realFetch(url, init);
}) as typeof fetch;

function capture<T>(fn: () => Promise<T>): Promise<{ value: T; lines: any[] }> {
  const lines: string[] = [];
  const orig = console.log;
  const origErr = console.error;
  console.log = (m: string) => { lines.push(String(m)); };
  console.error = () => {};
  return fn().then((value) => ({ value, lines: lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) }))
    .finally(() => { console.log = orig; console.error = origErr; });
}

interface Out { status: number; html: string; redirect?: string; cookies: string[] }
function stubRes(): { res: any; out: Out } {
  const out: Out = { status: 200, html: '', cookies: [] };
  const res = {
    headersSent: false,
    status(c: number) { out.status = c; return this; },
    type() { return this; },
    send(b: string) { out.html = b; return this; },
    redirect(c: number, u: string) { out.status = c; out.redirect = u; return this; },
    cookie(n: string, v: string) { out.cookies.push(`${n}=${v}`); return this; },
    clearCookie() { return this; },
  };
  return { res, out };
}

const provider = new ConnectOAuthProvider();
const IP = '198.51.100.20';

/** Open the start-page Reconnect, POST it, and come back from Google as `email`. */
async function startFlow(email: string) {
  const page = stubRes();
  await provider.renderStartReconnect(REG, rec?.expiresAt ? 'expired' : 'revoked', page.res);
  const cookie = page.out.cookies[0];
  const state = /name="reconnect_state" value="([0-9a-f]+)"/.exec(page.out.html)![1];
  const post = stubRes();
  await provider.handleReconnect({ headers: { cookie }, body: { reconnect_state: state }, ip: IP } as any, post.res);
  assert.equal(post.out.status, 303);
  assert.ok(post.out.redirect!.startsWith('https://trust.example/auth/google?'), 'the same Trust Google sign-in');
  const cb = stubRes();
  const { lines } = await capture(() => provider.handleTrustCallback({ headers: { cookie }, query: { sso_code: email }, ip: IP } as any, cb.res));
  return { page: page.out, cb: cb.out, lines: lines.filter((l) => l.event === 'connect_registration_reconnect') };
}

beforeEach(() => reset());

// ── the decision ──────────────────────────────────────────────────────────────

test('revive allowed: intended address (any case) + admin on the tenant → revived, same id, one audit line', async () => {
  const { value, lines } = await capture(() => attemptReconnect(REG, 'OWNER@Example.com', { clientAddr: IP, via: 'authorize' }));
  assert.equal(value.result, 'revived');
  assert.deepEqual(revived, [REG]);
  assert.equal(lines.length, 1);
  assert.deepEqual(
    { e: lines[0].event, r: lines[0].registration_id, m: lines[0].email, res: lines[0].result, a: lines[0].client_addr },
    { e: 'connect_registration_reconnect', r: REG, m: OWNER, res: 'revived', a: IP },
  );
});

test('revive allowed through an admin or tenant_admin row on an ANCESTOR', async () => {
  for (const role of ['admin', 'super_admin', 'tenant_admin']) {
    reset({}, [{ email: OWNER, role, tenantId: ROOT }]);
    const { value } = await capture(() => attemptReconnect(REG, OWNER, { clientAddr: IP, via: 'authorize' }));
    assert.equal(value.result, 'revived', role);
  }
});

test('wrong email refused, even when that address is an admin of the tenant', async () => {
  reset({}, [{ email: 'boss@example.com', role: 'super_admin', tenantId: ROOT }]);
  const { value, lines } = await capture(() => attemptReconnect(REG, 'boss@example.com', { clientAddr: IP, via: 'authorize' }));
  assert.equal(value.result, 'refused');
  assert.deepEqual(revived, []);
  assert.equal(lines[0].result, 'refused');
  assert.equal(lines[0].email, 'boss@example.com');
});

test('non-admin refused: a user seat on the tenant, or admin on an unrelated tenant', async () => {
  for (const seat of [[{ email: OWNER, role: 'user', tenantId: CHILD }], [{ email: OWNER, role: 'admin', tenantId: OTHER }], []]) {
    reset({}, seat);
    const { value } = await capture(() => attemptReconnect(REG, OWNER, { clientAddr: IP, via: 'authorize' }));
    assert.equal(value.result, 'refused');
    assert.deepEqual(revived, []);
  }
});

test('block_reconnect refused, even for the intended admin', async () => {
  reset({ blockReconnect: true });
  const { value } = await capture(() => attemptReconnect(REG, OWNER, { clientAddr: IP, via: 'authorize' }));
  assert.equal(value.result, 'refused');
  assert.deepEqual(revived, []);
});

test('expired path: an expired (not revoked) registration is revived too', async () => {
  reset({ revokedAt: null, expiresAt: '2026-12-01T00:00:00.000Z' });
  const { value } = await capture(() => attemptReconnect(REG, OWNER, { clientAddr: IP, via: 'start' }));
  assert.equal(value.result, 'revived');
  assert.equal(value.reason, 'was_expired');
});

test('holdsAdminOn is the admin-role rule: on the tenant or above it, never below or beside', () => {
  const anc = new Set([PARENT, ROOT]);
  assert.ok(holdsAdminOn([{ email: OWNER, role: 'tenant_admin', tenantId: CHILD }], OWNER, CHILD, anc));
  assert.ok(holdsAdminOn([{ email: '*@example.com', role: 'admin', tenantId: PARENT }], OWNER, CHILD, anc));
  assert.ok(!holdsAdminOn([{ email: OWNER, role: 'user', tenantId: CHILD }], OWNER, CHILD, anc));
  assert.ok(!holdsAdminOn([{ email: OWNER, role: 'admin', tenantId: OTHER }], OWNER, CHILD, anc));
  assert.ok(!holdsAdminOn([{ email: 'x@example.com', role: 'admin', tenantId: CHILD }], OWNER, CHILD, anc));
});

// ── the pages and the full browser flow ───────────────────────────────────────

test('the Reconnect page names nothing: no tenant, no labels, no address, no id; button POSTs with state', () => {
  for (const status of ['revoked', 'expired'] as const) {
    const html = renderReconnectPage({ status, action: '/oauth/reconnect', state: 'abc' });
    assert.ok(html.includes(status === 'revoked' ? 'This connection was turned off' : 'This connection has expired'));
    assert.ok(html.includes('<form method="POST" action="/oauth/reconnect">'));
    assert.ok(html.includes('name="reconnect_state" value="abc"'));
    assert.ok(html.includes('>Reconnect</button>'));
    for (const leak of [TENANT_NAME, OWNER, REG, 'Connecting to', 'Sign in with']) assert.ok(!html.includes(leak), leak);
  }
});

test('start-page flow, allowed: the same registration is revived and the page says go back to Claude', async () => {
  const { page, cb, lines } = await startFlow(OWNER);
  assert.equal(page.status, 410);
  assert.equal(cb.status, 200);
  assert.ok(cb.html.includes('Reconnected — go back to Claude and start a new session.'));
  assert.deepEqual(revived, [REG]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].via, 'start');
  assert.equal(lines[0].client_addr, IP);
});

test('start-page flow, expired path: revived', async () => {
  reset({ revokedAt: null, expiresAt: '2026-12-01T00:00:00.000Z' });
  const { page, cb } = await startFlow(OWNER);
  assert.ok(page.html.includes('This connection has expired'));
  assert.equal(cb.status, 200);
  assert.deepEqual(revived, [REG]);
});

test('the refused page is byte-identical across every reason, and names nothing', async () => {
  const pages: string[] = [];
  const cases: Array<() => void> = [
    () => reset({}, [{ email: 'boss@example.com', role: 'admin', tenantId: CHILD }]), // wrong email (signs in as boss)
    () => reset({}, [{ email: OWNER, role: 'user', tenantId: CHILD }]),               // not an admin
    () => reset({ blockReconnect: true }),                                              // hard revoke
    () => { reset(); throwOnLoad = true; },                                             // lookup failure
  ];
  const who = ['boss@example.com', OWNER, OWNER, OWNER];
  for (let i = 0; i < cases.length; i += 1) {
    cases[i]();
    const { cb, lines } = await startFlow(who[i]);
    assert.equal(cb.status, 403, `case ${i}`);
    assert.equal(lines.length, 1, `case ${i} audit`);
    assert.notEqual(lines[0].result, 'revived');
    pages.push(cb.html);
  }
  rec = undefined; // unknown registration
  {
    const { cb } = await startFlow(OWNER);
    pages.push(cb.html);
  }
  assert.equal(new Set(pages).size, 1, 'one page for every reason');
  assert.equal(pages[0], renderReconnectRefused());
  for (const leak of [TENANT_NAME, OWNER, 'boss@example.com', REG, 'blocked', 'email']) assert.ok(!pages[0].includes(leak), leak);
  assert.deepEqual(revived, []);
});

test('CSRF: a Reconnect POST with no state, a wrong state, or no cookie never reaches Google', async () => {
  const page = stubRes();
  await provider.renderStartReconnect(REG, 'revoked', page.res);
  const cookie = page.out.cookies[0];
  for (const body of [{}, { reconnect_state: '' }, { reconnect_state: 'f'.repeat(64) }]) {
    const r = stubRes();
    const { lines } = await capture(() => provider.handleReconnect({ headers: { cookie }, body, ip: IP } as any, r.res));
    assert.equal(r.out.status, 403);
    assert.equal(r.out.redirect, undefined);
    assert.equal(lines.find((l) => l.event === 'connect_registration_reconnect')?.reason, 'bad_state');
  }
  const state = /name="reconnect_state" value="([0-9a-f]+)"/.exec(page.out.html)![1];
  const nc = stubRes();
  await capture(() => provider.handleReconnect({ headers: {}, body: { reconnect_state: state }, ip: IP } as any, nc.res));
  assert.equal(nc.out.redirect, undefined);
  assert.equal(nc.out.status, 400);
});

test('a start-page transaction can never take the Continue (code-issuing) path', async () => {
  const page = stubRes();
  await provider.renderStartReconnect(REG, 'revoked', page.res);
  const r = stubRes();
  await provider.handleContinue({ headers: { cookie: page.out.cookies[0] } } as any, r.res);
  assert.equal(r.out.status, 400);
  assert.equal(r.out.redirect, undefined);
});

test('authorize flow, allowed: revive, then the NORMAL registered sign-in carries on for the waiting client', async () => {
  const txn = 'd'.repeat(64);
  await store.put(txn, 'auth', {
    clientId: 'client-1', redirectUri: 'http://127.0.0.1:5555/cb', codeChallenge: 'x', state: 's',
    registrationId: REG, reconnectState: 'e'.repeat(64), expiresAt: Date.now() + 60_000,
  }, Date.now() + 60_000);
  const cookie = `connect_txn=${txn}`;
  const post = stubRes();
  await provider.handleReconnect({ headers: { cookie }, body: { reconnect_state: 'e'.repeat(64) }, ip: IP } as any, post.res);
  assert.equal(post.out.status, 303);
  let handedOn: any;
  (provider as any).completeRegisteredSignIn = async (_res: unknown, pend: any, identity: any) => { handedOn = { pend, identity }; };
  const cb = stubRes();
  const { lines } = await capture(() => provider.handleTrustCallback({ headers: { cookie }, query: { sso_code: OWNER }, ip: IP } as any, cb.res));
  assert.deepEqual(revived, [REG]);
  assert.equal(handedOn.pend.registrationId, REG, 'the SAME registration id');
  assert.equal(handedOn.pend.redirectUri, 'http://127.0.0.1:5555/cb');
  assert.equal(handedOn.identity.email, OWNER);
  assert.equal(lines.filter((l) => l.event === 'connect_registration_reconnect')[0].via, 'authorize');
});

// ── the revoke route: block_reconnect, who and why ────────────────────────────

async function withApi(deps: Record<string, unknown>, fn: (base: string) => Promise<void>) {
  const app = express();
  mountRegistrationsApi(app, deps as any);
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  try { await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); } finally { server.close(); }
}
const adminTok = () => `Bearer ${jwt.sign({ role: 'admin', tenant_id: PARENT, email: 'revoker@example.com', app_id: process.env.CONNECT_TRUST_APP_ID }, trust.privateKey, { algorithm: 'RS256', expiresIn: '5m' })}`;
const scopeOf = async () => [PARENT, CHILD];
function fullSummary(): any {
  return {
    registration_id: REG, status: 'revoked', session_label: 'S', folder_label: 'F',
    tenant: { id: CHILD, short_id: CHILD.slice(0, 8), name: TENANT_NAME }, intended_email: OWNER, intended_role: 'admin',
    seats: [], created_at: null, created_by: null, expires_at: null, revoked_at: '2026-12-14T00:00:00.000Z', last_used_at: null,
    resource_url: 'r', sign_in_url: 's',
  };
}

test('revoke: records who (caller address) and why (optional reason); block_reconnect defaults to false', async () => {
  const calls: any[] = [];
  const revoke = async (id: string, _s: unknown, opts: any) => {
    calls.push({ id, ...opts });
    return { blockReconnect: opts.blockReconnect === true, revokedAt: '2026-12-14T00:00:00.000Z', revokedBy: opts.revokedBy, revokeReason: opts.reason };
  };
  await capture(() => withApi({ revokeRegistration: revoke, registrationSummary: async () => fullSummary(), scopeOf }, async (base) => {
    const post = (body: unknown) => fetch(`${base}/connect/v1/registrations/${REG}/revoke`, {
      method: 'POST', headers: { authorization: adminTok(), 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const a = await post({ reason: '  laptop lost \n ' });
    assert.equal(a.status, 200);
    const aj = await a.json();
    assert.deepEqual({ by: aj.revoked_by, why: aj.revoke_reason, block: aj.block_reconnect }, { by: 'revoker@example.com', why: 'laptop lost', block: false });
    const b = await post({ block_reconnect: true });
    assert.equal((await b.json()).block_reconnect, true);
    assert.equal((await post({ block_reconnect: 'yes' })).status, 400);
    assert.equal((await post({ reason: 42 })).status, 400);
    assert.equal((await post({ reason: 'x'.repeat(900) })).status, 200);
  }));
  assert.deepEqual(calls.slice(0, 2).map((c) => [c.revokedBy, c.reason, c.blockReconnect]), [
    ['revoker@example.com', 'laptop lost', false],
    ['revoker@example.com', null, true],
  ]);
  assert.equal(calls[2].reason.length, 500, 'reason capped');
});

test('the admin list shows revoked_by and revoke_reason; the public summary shows strangers nothing new', async () => {
  const listed = [{
    registrationId: REG, tenantId: CHILD, sessionLabel: 'S', folderLabel: 'F', createdByUser: OWNER, intendedEmail: OWNER,
    createdAt: '2026-12-01T00:00:00.000Z', expiresAt: null, revokedAt: '2026-12-14T00:00:00.000Z', lastUsedAt: null,
    revokedBy: 'revoker@example.com', revokeReason: 'laptop lost',
  }];
  await capture(() => withApi({ listRegistrations: async () => listed, registrationSummary: async () => fullSummary(), scopeOf }, async (base) => {
    const l = await (await fetch(`${base}/connect/v1/registrations`, { headers: { authorization: adminTok() } })).json();
    assert.equal(l.registrations[0].revoked_by, 'revoker@example.com');
    assert.equal(l.registrations[0].revoke_reason, 'laptop lost');
    const noAuth = await fetch(`${base}/connect/v1/registrations`);
    assert.equal(noAuth.status, 401);
    const pub = await (await fetch(`${base}/connect/v1/registrations/${REG}/summary`)).json();
    assert.deepEqual(Object.keys(pub).sort(), ['folder_label', 'registration_id', 'resource_url', 'session_label', 'sign_in_url', 'status', 'tenant']);
    const blob = JSON.stringify(pub);
    for (const leak of ['revoker@example.com', 'laptop lost', 'revoked_by', 'revoke_reason', 'block_reconnect']) assert.ok(!blob.includes(leak), leak);
  }));
});
