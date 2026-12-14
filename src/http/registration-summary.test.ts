// -- ClaudeCode 2026-11-28 (security, order B2): the public registration summary names no
// people; the full record (seat roster, intended account) goes only to a signed-in admin of
// that tenant or of a tenant above it. No database: the scope lookup is passed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import jwt from 'jsonwebtoken';

const trust = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.TRUST_JWT_PUBLIC_KEY = trust.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const { summaryForRequest } = await import('./registrations-api.js');
const { publicSummary } = await import('./registrations.js');
type Full = Parameters<typeof publicSummary>[0];

const TENANT = '11111111-1111-4111-8111-111111111111';
const REG = '22222222-2222-4222-8222-222222222222';

function full(over: Partial<Full> = {}): Full {
  return {
    registration_id: REG,
    status: 'active',
    session_label: 'Example session',
    folder_label: 'example-folder',
    tenant: { id: TENANT, short_id: TENANT.slice(0, 8), name: 'Example Co' },
    intended_email: 'person@example.com',
    intended_role: 'admin',
    seats: [{ email: 'person@example.com', role: 'admin' }, { email: 'other@example.com', role: 'user' }] as Full['seats'],
    created_at: '2026-11-01T00:00:00Z',
    created_by: 'creator@example.com',
    expires_at: null,
    revoked_at: null,
    last_used_at: null,
    resource_url: `https://connect.example/mcp/r/${REG}`,
    sign_in_url: `https://connect.example/authorize/r/${REG}`,
    ...over,
  };
}

const token = (claims: Record<string, unknown>, key = trust.privateKey) =>
  `Bearer ${jwt.sign(claims, key, { algorithm: 'RS256', expiresIn: '5m' })}`;
const req = (authorization?: string) => ({ headers: authorization ? { authorization } : {} });
const scope = (ids: string[]) => async () => ids;

function assertPublic(v: Record<string, unknown>) {
  assert.deepEqual(Object.keys(v).sort(), ['folder_label', 'registration_id', 'resource_url', 'session_label', 'sign_in_url', 'status', 'tenant'].sort());
  assert.deepEqual(v.tenant, { name: 'Example Co' });
  const blob = JSON.stringify(v);
  for (const leak of ['person@example.com', 'other@example.com', 'creator@example.com', TENANT]) assert.ok(!blob.includes(leak), leak);
}

test('no token: labels, tenant name, status and links only', async () => {
  const v = await summaryForRequest(req(), full(), scope([TENANT]));
  assertPublic(v as Record<string, unknown>);
  assert.equal((v as { status: string }).status, 'active');
});

test('a revoked registration shows no roster to the public either', async () => {
  const v = await summaryForRequest(req(), full({ status: 'revoked', revoked_at: '2026-11-20T00:00:00Z' }), scope([]));
  assertPublic(v as Record<string, unknown>);
  assert.equal((v as { status: string }).status, 'revoked');
});

test('an admin whose scope holds the tenant gets the full summary with seats', async () => {
  const v = await summaryForRequest(req(token({ role: 'admin', tenant_id: TENANT, email: 'a@example.com' })), full(), scope([TENANT]));
  assert.equal((v as Full).seats.length, 2);
  assert.equal((v as Full).intended_email, 'person@example.com');
});

test('an admin of another tenant gets the public view', async () => {
  const v = await summaryForRequest(req(token({ role: 'admin', tenant_id: 'x', email: 'a@example.com' })), full(), scope(['33333333-3333-4333-8333-333333333333']));
  assertPublic(v as Record<string, unknown>);
});

test('a role-user seat on the tenant gets the public view', async () => {
  const v = await summaryForRequest(req(token({ role: 'user', tenant_id: TENANT, email: 'u@example.com' })), full(), scope([TENANT]));
  assertPublic(v as Record<string, unknown>);
});

test('a token not signed by Trust gets the public view', async () => {
  const v = await summaryForRequest(req(token({ role: 'super_admin', tenant_id: TENANT }, other.privateKey)), full(), scope([TENANT]));
  assertPublic(v as Record<string, unknown>);
});

test('an unknown id (no tenant) gets the public view with status unknown', async () => {
  const v = await summaryForRequest(req(token({ role: 'super_admin', tenant_id: TENANT })), full({ status: 'unknown' as Full['status'], tenant: null, seats: [] }), scope([TENANT]));
  assert.equal((v as { status: string }).status, 'unknown');
  assert.equal((v as { tenant: unknown }).tenant, null);
  assert.ok(!('seats' in (v as object)));
});

test('a scope lookup that fails falls back to the public view', async () => {
  const v = await summaryForRequest(req(token({ role: 'admin', tenant_id: TENANT })), full(), async () => { throw new Error('db down'); });
  assertPublic(v as Record<string, unknown>);
});

// ── H2 (2026-11-28): every read of the FULL record is recorded; public reads are not ── ClaudeCode
function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  return { lines, restore: () => { console.log = orig; } };
}

test('H2: a full-record read leaves one line with the reader, tenant, registration and right-most address', async () => {
  const cap = captureLogs();
  try {
    // -- review: the address is req.ip (trust proxy true = left-most entry), never the right-most
    const r = { ip: '198.51.100.9', headers: { authorization: token({ sub: 'u', email: 'admin@example.com', role: 'admin', tenant_id: TENANT }), 'x-forwarded-for': '198.51.100.9, 203.0.113.1', 'user-agent': 'Admin/1' } };
    const out = await summaryForRequest(r as any, full(), scope([TENANT]));
    assert.ok('seats' in out, 'the admin got the full record');
  } finally { cap.restore(); }
  const reads = cap.lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((l) => l?.event === 'connect_registration_full_read');
  assert.equal(reads.length, 1);
  assert.deepEqual(
    { e: reads[0].caller_email, t: reads[0].tenant_id, r: reads[0].registration_id, a: reads[0].client_addr, ua: reads[0].ua },
    { e: 'admin@example.com', t: TENANT, r: REG, a: '198.51.100.9', ua: 'Admin/1' },
  );
  assert.ok(!cap.lines.join('\n').includes('other@example.com'), 'the roster itself is never logged');
});

test('H2: a public (or non-admin) read is not a full read and is not recorded as one', async () => {
  const cap = captureLogs();
  try {
    await summaryForRequest(req() as any, full(), scope([TENANT]));
    await summaryForRequest(req(token({ sub: 'u', email: 'user@example.com', role: 'user', tenant_id: TENANT })) as any, full(), scope([TENANT]));
  } finally { cap.restore(); }
  assert.equal(cap.lines.filter((l) => l.includes('connect_registration_full_read')).length, 0);
});

test('H2: the wrong-account page says which account the visitor signed in with — and names no other', async () => {
  const { renderSeatRefused } = await import('./interstitial.js');
  const html = renderSeatRefused({ email: 'visitor@example.net', tenantName: 'Example Co', intendedEmail: null, retryUrl: '/authorize/r/x' });
  assert.ok(html.includes('<p class="signedin">You signed in as visitor@example.net</p>'), 'styled line');
  assert.ok(html.includes('Sign in with an account that has a seat on <b>Example Co</b>.'));
  assert.ok(!html.includes('person@example.com'));
  const escaped = renderSeatRefused({ email: '<b>x</b>@example.net', tenantName: 'T', intendedEmail: null });
  assert.ok(!escaped.includes('<b>x</b>'), 'escaped');
});

test('H2 review: the revoke route records its full-record answer (via: revoke), and the line has a style rule', async () => {
  const { recordFullRead } = await import('./registrations-api.js');
  const lines: string[] = [];
  const orig = console.log;
  console.log = (m: string) => { lines.push(String(m)); };
  try { recordFullRead({ ip: '198.51.100.10', headers: {} } as any, { email: 'a@example.com', role: 'admin', tenantId: TENANT, isPlatformAdmin: false } as any, full(), 'revoke'); } finally { console.log = orig; }
  const l = JSON.parse(lines[0]);
  assert.equal(l.via, 'revoke');
  assert.equal(l.client_addr, '198.51.100.10');
  const { readFileSync } = await import('node:fs');
  const api = readFileSync(new URL('./registrations-api.ts', import.meta.url), 'utf8');
  assert.ok(api.includes("recordFullRead(req, caller, fullAfter, 'revoke'")); // ClaudeCode 2026-12-14: now also passes reason + block flag
  const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
  assert.ok(ui.includes('.signedin{'));
});
