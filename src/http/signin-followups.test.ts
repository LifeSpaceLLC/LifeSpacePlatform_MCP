// -- ClaudeCode 2026-11-28 (security, order D3): follow-ups to the public-summary change.
// No database: the summary read and the scope lookup are passed in; the scope comes from an
// in-memory tenant tree walked the same way as getSubtreeIds (own tenant + descendants).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import express from 'express';

const trust = generateKeyPairSync('rsa', { modulusLength: 2048 });
process.env.TRUST_JWT_PUBLIC_KEY = trust.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const { summaryForRequest, mountRegistrationsApi } = await import('./registrations-api.js');
const { publicSummary } = await import('./registrations.js');
const { renderInterstitial } = await import('./interstitial.js');
const { noStorePages, isNoStorePath } = await import('./no-store.js');
type Full = Parameters<typeof publicSummary>[0];

// ROOT ─┬─ PARENT ─┬─ CHILD (the registration's tenant)
//       │          └─ SIBLING
//       └─ OTHER
const ROOT = 'a0000000-0000-4000-8000-000000000000';
const PARENT = 'a0000000-0000-4000-8000-000000000001';
const CHILD = 'a0000000-0000-4000-8000-000000000002';
const SIBLING = 'a0000000-0000-4000-8000-000000000003';
const OTHER = 'a0000000-0000-4000-8000-000000000004';
const PARENT_OF: Record<string, string | null> = { [ROOT]: null, [PARENT]: ROOT, [CHILD]: PARENT, [SIBLING]: PARENT, [OTHER]: ROOT };
async function subtreeScope(caller: { tenantId: string }): Promise<string[]> {
  const out = new Set([caller.tenantId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [id, p] of Object.entries(PARENT_OF)) if (p && out.has(p) && !out.has(id)) { out.add(id); grew = true; }
  }
  return [...out];
}

const REG = '22222222-2222-4222-8222-222222222222';
function full(over: Partial<Full> = {}): Full {
  return {
    registration_id: REG, status: 'active', session_label: 'Example session', folder_label: 'example-folder',
    tenant: { id: CHILD, short_id: CHILD.slice(0, 8), name: 'Child Co' },
    intended_email: 'person@example.com', intended_role: 'admin',
    seats: [{ email: 'person@example.com', role: 'admin' }] as Full['seats'],
    created_at: '2026-11-01T00:00:00Z', created_by: 'creator@example.com', expires_at: null, revoked_at: null, last_used_at: null,
    resource_url: `https://connect.example/mcp/r/${REG}`, sign_in_url: `https://connect.example/authorize/r/${REG}`,
    ...over,
  };
}
const tok = (claims: Record<string, unknown>, opts: jwt.SignOptions = { expiresIn: '5m' }) =>
  jwt.sign(claims, trust.privateKey, { algorithm: 'RS256', ...opts });
const req = (authorization?: string) => ({ headers: authorization ? { authorization } : {} });
const isFull = (v: unknown) => Array.isArray((v as Full).seats);

test('an EXPIRED registration: the public gets the public view; an entitled admin still gets the record', async () => {
  const exp = full({ status: 'expired', expires_at: '2026-11-02T00:00:00Z' });
  const pub = await summaryForRequest(req(), exp, subtreeScope);
  assert.equal((pub as { status: string }).status, 'expired');
  assert.ok(!isFull(pub));
  assert.ok(isFull(await summaryForRequest(req(`Bearer ${tok({ role: 'admin', tenant_id: PARENT })}`), exp, subtreeScope)));
});

test('an EXPIRED token gets the public view', async () => {
  const old = tok({ role: 'admin', tenant_id: CHILD, exp: Math.floor(Date.now() / 1000) - 60 }, {});
  assert.ok(!isFull(await summaryForRequest(req(`Bearer ${old}`), full(), subtreeScope)));
});

test('a malformed Authorization header gets the public view', async () => {
  for (const h of ['Bearer', 'Bearer ', 'bearer x.y.z', 'Basic dXNlcjpwYXNz', 'Bearer not-a-jwt', `Token ${tok({ role: 'admin', tenant_id: CHILD })}`]) {
    assert.ok(!isFull(await summaryForRequest(req(h), full(), subtreeScope)), h);
  }
});

test('real tree: admin of the PARENT or the tenant itself sees the record; SIBLING, OTHER and a CHILD of nothing do not', async () => {
  const as = (tenant_id: string, role = 'admin') => summaryForRequest(req(`Bearer ${tok({ role, tenant_id })}`), full(), subtreeScope);
  assert.ok(isFull(await as(ROOT)), 'root (ancestor)');
  assert.ok(isFull(await as(PARENT)), 'parent');
  assert.ok(isFull(await as(CHILD)), 'the tenant itself');
  assert.ok(!isFull(await as(SIBLING)), 'sibling');
  assert.ok(!isFull(await as(OTHER)), 'other branch');
  assert.ok(!isFull(await as(CHILD, 'user')), 'role user on the tenant');
});

async function serve(app: express.Express): Promise<{ url: string; close: () => void }> {
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('route: anonymous on an unknown id → 200 public view, status unknown; no-store and Vary: Authorization', async () => {
  const app = express();
  mountRegistrationsApi(app, {
    registrationSummary: async (id: string) => full({ registration_id: id, status: 'unknown' as Full['status'], tenant: null, seats: [], intended_email: null, intended_role: null, created_by: null }),
    scopeOf: subtreeScope,
  });
  const s = await serve(app);
  try {
    const r = await fetch(`${s.url}/connect/v1/registrations/${REG}/summary`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.match(String(r.headers.get('vary')), /authorization/i);
    const body = await r.json() as Record<string, unknown>;
    assert.equal(body.status, 'unknown');
    assert.equal(body.tenant, null);
    assert.ok(!('seats' in body) && !('intended_email' in body));
    assert.equal((await fetch(`${s.url}/connect/v1/registrations/not-an-id/summary`)).status, 400);
  } finally { s.close(); }
});

test('route: an entitled admin gets the full record through the route, with the same headers', async () => {
  const app = express();
  mountRegistrationsApi(app, { registrationSummary: async () => full(), scopeOf: subtreeScope });
  const s = await serve(app);
  try {
    const r = await fetch(`${s.url}/connect/v1/registrations/${REG}/summary`, { headers: { authorization: `Bearer ${tok({ role: 'admin', tenant_id: PARENT })}` } });
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.ok(isFull(await r.json()));
  } finally { s.close(); }
});

const page = (s: Full) => renderInterstitial({
  clientName: 'Claude', continueUrl: '/oauth/continue', cancelUrl: '/oauth/cancel',
  authorizeUrl: s.sign_in_url, origin: 'claude.ai', summary: s,
});

test('sign-in page names the account only while the registration is ACTIVE', () => {
  assert.ok(page(full()).includes('person@example.com'));
  for (const st of ['expired', 'revoked'] as const) {
    const p = page(full({ status: st, revoked_at: st === 'revoked' ? '2026-11-20T00:00:00Z' : null }));
    assert.ok(!p.includes('person@example.com'), st);
    assert.ok(!p.includes('href="/oauth/continue"'), `${st} refuses Continue`);
  }
});

test('the no-seat refusal never names the intended account (call site passes null)', () => {
  const src = readFileSync(new URL('./oauth-provider.ts', import.meta.url), 'utf8');
  const call = src.slice(src.indexOf('renderSeatRefused({'), src.indexOf('renderSeatRefused({') + 400);
  assert.match(call, /intendedEmail:\s*null/);
  assert.ok(!/intendedEmail:\s*reg\.intendedEmail/.test(src));
});

test('no-store on the start and sign-in pages, not on everything', async () => {
  for (const p of ['/start/r/abc', '/start/r/abc/guide.md', '/oauth/continue', '/oauth/cancel', '/oauth/trust/callback', '/oauth/consent', '/authorize', '/authorize/r/abc']) assert.equal(isNoStorePath(p), true, p);
  for (const p of ['/health', '/start', '/mcp', '/.well-known/oauth-authorization-server', '/authorizex']) assert.equal(isNoStorePath(p), false, p);
  const app = express();
  app.use(noStorePages);
  app.get('/start/r/:id', (_q, r) => { r.type('html').send('<p>x</p>'); });
  app.get('/health', (_q, r) => { r.json({ ok: true }); });
  const s = await serve(app);
  try {
    assert.equal((await fetch(`${s.url}/start/r/${REG}`)).headers.get('cache-control'), 'no-store');
    assert.equal((await fetch(`${s.url}/health`)).headers.get('cache-control'), null);
  } finally { s.close(); }
});
