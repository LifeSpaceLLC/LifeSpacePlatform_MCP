// ClaudeCode 2026-08-19 12:26 PM PDT
// -- ClaudeCode: CONNECTION REGISTRATIONS — the server-side record that lets the
// sign-in page state facts instead of repeating caller-typed text.
//
// WHY THIS EXISTS. The 08-06 interstitial could only show `label` / `tenant_hint`
// off the /authorize URL, correctly marked UNVERIFIED — and connector clients
// (mcp-remote, Claude Code's http transport) build that URL themselves from our
// OAuth metadata, so those params usually never arrived at all. The page read
// "no label given / Requested by: your computer", and a person was expected to
// sign in blind, often in the wrong Chrome profile.
//
// A registration is created BEFORE any sign-in by a tenant admin, and its id
// travels in the RESOURCE URL (`/mcp/r/<registration_id>`) that goes in
// `.mcp.json`. Clients discover the authorization endpoint from that resource's
// metadata, so the id reaches /authorize structurally — nobody typed it. That is
// what makes everything below presentable as VERIFIED.
//
// Everything here is a READ against server records: this table for the
// session/folder/validity, `ls_global_tenants` for the tenant name, and Trust's
// own `trust_app_roles` for who holds a seat. No Trust write path is touched,
// and no caller-supplied string reaches the verified block.
import { sql } from './db.js';
// ClaudeCode 2026-08-21 — the ONE seat definition. The page's "sign in with"
// line and the sign-in guard now read the same rule; see memberships.ts.
import { roleOnTenant } from './memberships.js';

export type RegistrationStatus = 'active' | 'revoked' | 'expired' | 'unknown';

export interface Registration {
  registrationId: string;
  tenantId: string;
  sessionLabel: string;
  folderLabel: string | null;
  createdByUser: string | null;
  /** ClaudeCode 2026-08-21 — the ONE person this connection was registered for.
   *  Display-only guidance: a seat still decides access. Null on rows that
   *  predate the column and had no creator to backfill from. */
  intendedEmail: string | null;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  /** ClaudeCode 2026-12-14 — who did the LAST revoke (caller email) and why
   *  (optional, free text from the revoke request); kept after a revive. ADMIN ONLY: the list route shows them;
   *  RegistrationSummary and the public summary never carry them. */
  revokedBy?: string | null;
  revokeReason?: string | null;
  /** When the last revoke happened. Survives a revive, unlike revokedAt. */
  lastRevokedAt?: string | null;
}

/** One person (or domain grant) holding a seat on the registered tenant. This is
 *  the line that lets someone pick the right Chrome profile BEFORE clicking. */
export interface Seat {
  email: string;
  role: string;
  /** 'account' = a specific address; 'domain' = a `*@company.com` wildcard grant. */
  kind: 'account' | 'domain';
}

/** The public, non-secret summary rendered on the sign-in page and returned by
 *  `GET /connect/v1/registrations/:id/summary`. Nothing here is a credential. */
export interface RegistrationSummary {
  registration_id: string;
  status: RegistrationStatus;
  session_label: string | null;
  folder_label: string | null;
  tenant: { id: string; short_id: string; name: string } | null;
  /** The single account the sign-in page names. Never a roster. */
  intended_email: string | null;
  /** That account's role on this tenant, by the seat rule — null if it has none. */
  intended_role: string | null;
  seats: Seat[];
  created_at: string | null;
  created_by: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at: string | null;
  resource_url: string;
  sign_in_url: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRegistrationId(v: unknown): v is string {
  return typeof v === 'string' && UUID_RE.test(v);
}

function connectBaseUrl(): string {
  return process.env.CONNECT_BASE_URL ?? 'https://connect.lifespace.com';
}

/** The URL that goes in `.mcp.json` for this registration. */
export function resourceUrl(registrationId: string): string {
  return `${connectBaseUrl()}/mcp/r/${registrationId}`;
}

/** The per-registration authorize endpoint advertised in AS metadata. */
export function authorizeUrlFor(registrationId: string): string {
  return `${connectBaseUrl()}/authorize/r/${registrationId}`;
}

/** The per-registration OAuth issuer (its AS metadata lives at
 *  `/.well-known/oauth-authorization-server/r/<id>` per RFC 8414). */
export function issuerFor(registrationId: string): string {
  return `${connectBaseUrl()}/r/${registrationId}`;
}

/** Pull a registration id out of a `/mcp/r/<id>` resource URL (RFC 8707
 *  `resource`), or out of an `/authorize/r/<id>` path. Returns undefined for
 *  anything else — a malformed id is simply "no registration", never an error. */
export function registrationIdFromPath(pathOrUrl: string | undefined): string | undefined {
  if (!pathOrUrl) return undefined;
  let p = pathOrUrl;
  try {
    p = new URL(pathOrUrl, connectBaseUrl()).pathname;
  } catch {
    /* already a path */
  }
  const m = /^\/(?:mcp|authorize)\/r\/([^/?#]+)/.exec(p.split('?')[0]);
  const id = m?.[1];
  return isRegistrationId(id) ? id.toLowerCase() : undefined;
}

// ---------------------------------------------------------------------------
// Reads

export async function getRegistration(id: string): Promise<Registration | undefined> {
  if (!isRegistrationId(id)) return undefined;
  const rows = await sql`
    SELECT registration_id::text AS registration_id, tenant_id::text AS tenant_id,
           session_label, folder_label, created_by_user, intended_email,
           created_at, expires_at, revoked_at, last_used_at
      FROM ls_connect_registrations
     WHERE registration_id = ${id}::uuid
  `;
  const r = rows[0];
  if (!r) return undefined;
  return {
    registrationId: r.registration_id as string,
    tenantId: r.tenant_id as string,
    sessionLabel: (r.session_label as string) ?? '',
    folderLabel: (r.folder_label as string | null) ?? null,
    createdByUser: (r.created_by_user as string | null) ?? null,
    intendedEmail: (r.intended_email as string | null) ?? null,
    createdAt: iso(r.created_at),
    expiresAt: r.expires_at ? iso(r.expires_at) : null,
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
  };
}

/** Validity, decided here so the page, the Continue gate and the API all agree. */
export function statusOf(reg: Registration | undefined): RegistrationStatus {
  if (!reg) return 'unknown';
  if (reg.revokedAt) return 'revoked';
  if (reg.expiresAt && new Date(reg.expiresAt).getTime() <= Date.now()) return 'expired';
  return 'active';
}

/** Who holds a seat on this tenant — read straight from Trust's `trust_app_roles`
 *  by the SAME rule as memberships.holdsSeat: ANY app, exact address or `*@domain`
 *  grant. Administrative detail for the JSON summary; no page renders it.
 *
 *  ClaudeCode 2026-08-21 — this used to filter on CONNECT_TRUST_APP_ID, which made
 *  it a THIRD answer to the seat question and, on one customer tenant, a wrong one: the
 *  Connect app holds one row there while the grants people actually use arrive
 *  through the Platform app. Synthetic agent principals stay excluded — they never
 *  sign in through a browser. Deduped by address, highest privilege wins. */
export async function seatsForTenant(tenantId: string): Promise<Seat[]> {
  if (!UUID_RE.test(tenantId)) return [];
  const rows = await sql`
    SELECT DISTINCT ON (lower(email)) lower(email) AS email, role
      FROM trust_app_roles
     WHERE tenant_id = ${tenantId}
       AND email NOT LIKE '%@agents.internal'
     ORDER BY lower(email),
              CASE role WHEN 'super_admin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END
  `;
  return rows.map((r) => ({
    email: r.email as string,
    role: (r.role as string) ?? 'user',
    kind: (r.email as string).startsWith('*@') ? ('domain' as const) : ('account' as const),
  }));
}

async function tenantRow(tenantId: string): Promise<{ id: string; name: string } | null> {
  if (!UUID_RE.test(tenantId)) return null;
  const rows = await sql`
    SELECT id::text AS id, COALESCE(name, '(unnamed)') AS name
      FROM ls_global_tenants WHERE id = ${tenantId}::uuid
  `;
  const r = rows[0];
  return r ? { id: r.id as string, name: r.name as string } : null;
}

/** Everything the verified block needs, from server records only. Safe to serve
 *  publicly: labels an admin typed, a tenant name, seat addresses, timestamps.
 *  No token, no key, no client secret, no tenant data beyond the name. */
export async function registrationSummary(id: string): Promise<RegistrationSummary> {
  const reg = await getRegistration(id);
  const status = statusOf(reg);
  const tenant = reg ? await tenantRow(reg.tenantId) : null;
  // Seats are only meaningful for a registration that exists. Don't leak a
  // roster for an id that was never issued.
  const seats = reg ? await seatsForTenant(reg.tenantId) : [];
  // ClaudeCode 2026-08-21 — ONE named account, resolved through the same seat
  // rule the sign-in guard uses. The page used to render `seats` — the whole
  // tenant roster — which answered a question nobody asked ("who else could sign
  // in?") instead of the one that matters ("which account is THIS link for?").
  const intendedEmail = reg?.intendedEmail ?? null;
  const intendedRole = reg && intendedEmail
    ? (await roleOnTenant(intendedEmail, reg.tenantId).catch(() => undefined)) ?? null
    : null;
  return {
    registration_id: id,
    status,
    session_label: reg?.sessionLabel ?? null,
    folder_label: reg?.folderLabel ?? null,
    tenant: reg
      ? { id: reg.tenantId, short_id: reg.tenantId.slice(0, 8), name: tenant?.name ?? '(unknown tenant)' }
      : null,
    intended_email: intendedEmail,
    intended_role: intendedRole,
    seats,
    created_at: reg?.createdAt ?? null,
    created_by: reg?.createdByUser ?? null,
    expires_at: reg?.expiresAt ?? null,
    revoked_at: reg?.revokedAt ?? null,
    last_used_at: reg?.lastUsedAt ?? null,
    resource_url: resourceUrl(id),
    sign_in_url: authorizeUrlFor(id),
  };
}

/** -- ClaudeCode 2026-11-28 (security, order B2): what the PUBLIC summary route serves to a
 *  caller who is not an administrator of the registration's tenant. The labels, the tenant
 *  NAME, the status and the two links, nothing about people: no seat roster, no intended
 *  address or role, no creator, no tenant id, no timestamps. The 11-27 scan found the full
 *  roster (emails + roles) served to anyone holding an id, revoked registrations included.
 *  Connect's own pages still read the full summary server-side. */
export interface PublicRegistrationSummary {
  registration_id: string;
  status: RegistrationStatus;
  session_label: string | null;
  folder_label: string | null;
  tenant: { name: string } | null;
  resource_url: string;
  sign_in_url: string;
}

export function publicSummary(s: RegistrationSummary): PublicRegistrationSummary {
  return {
    registration_id: s.registration_id,
    status: s.status,
    session_label: s.session_label,
    folder_label: s.folder_label,
    tenant: s.tenant ? { name: s.tenant.name } : null,
    resource_url: s.resource_url,
    sign_in_url: s.sign_in_url,
  };
}

// ---------------------------------------------------------------------------
// Writes

export interface CreateRegistrationInput {
  tenantId: string;
  sessionLabel: string;
  folderLabel?: string | null;
  createdByUser?: string | null;
  /** Defaults to the creator — a registration always names ONE intended person. */
  intendedEmail?: string | null;
  expiresAt?: Date | null;
}

export async function createRegistration(input: CreateRegistrationInput): Promise<Registration> {
  const rows = await sql`
    INSERT INTO ls_connect_registrations (tenant_id, session_label, folder_label, created_by_user, intended_email, expires_at)
    VALUES (${input.tenantId}::uuid, ${input.sessionLabel}, ${input.folderLabel ?? null},
            ${input.createdByUser ?? null},
            ${(input.intendedEmail ?? input.createdByUser ?? null)},
            ${input.expiresAt ?? null})
    RETURNING registration_id::text AS registration_id, tenant_id::text AS tenant_id,
              session_label, folder_label, created_by_user, intended_email,
              created_at, expires_at, revoked_at, last_used_at
  `;
  const r = rows[0];
  return {
    registrationId: r.registration_id as string,
    tenantId: r.tenant_id as string,
    sessionLabel: r.session_label as string,
    folderLabel: (r.folder_label as string | null) ?? null,
    createdByUser: (r.created_by_user as string | null) ?? null,
    intendedEmail: (r.intended_email as string | null) ?? null,
    createdAt: iso(r.created_at),
    expiresAt: r.expires_at ? iso(r.expires_at) : null,
    revokedAt: null,
    lastUsedAt: null,
  };
}

/** Revoke is idempotent: the first revocation time (revoked_at) stands.
 *
 *  ClaudeCode 2026-12-14 — who, when and why. Every revoke stamps the caller's
 *  address, the time and the optional reason on last_revoked_by / last_revoked_at /
 *  last_revoke_reason. A revive (Reconnect) clears revoked_at but NEVER these, so
 *  the last revoke stays on record (review item 2).
 *
 *  A repeat revoke that brings something new (review item 5) updates it rather
 *  than silently keeping the old value: a given `reason` replaces the old one, a
 *  given `blockReconnect: true` turns the block on (it is ONE-WAY — `false`
 *  never turns it off; review N1), and the who/when
 *  move to this caller. A bare repeat revoke changes nothing. On a first revoke an
 *  absent reason is stored as null (it is a new revoke) and an absent block flag
 *  leaves the column as it is (NULL = Reconnect allowed).
 *  Returns undefined when nothing matched. */
export async function revokeRegistration(
  id: string,
  tenantIds: string[] | 'any',
  opts: { blockReconnect?: boolean; revokedBy?: string | null; reason?: string | null } = {},
): Promise<{ blockReconnect: boolean; revokedAt: string | null; revokedBy: string | null; revokeReason: string | null; lastRevokedAt: string | null } | undefined> {
  if (!isRegistrationId(id)) return undefined;
  const blockGiven = typeof opts.blockReconnect === 'boolean';
  const block = opts.blockReconnect === true;
  const reasonGiven = typeof opts.reason === 'string' && opts.reason.length > 0;
  // ClaudeCode 2026-12-14 (N1) — block_reconnect is ONE-WAY: a revoke can turn it
  // on, never off. Undoing a hard revoke means issuing a new registration. So only
  // `true` counts as "something new" here; a `false` is accepted and ignored.
  const changed = (blockGiven && block) || reasonGiven;
  const by = opts.revokedBy ?? null;
  const reason = reasonGiven ? (opts.reason as string) : null;
  const scope = tenantIds === 'any' ? null : tenantIds;
  const rows = await sql`
    UPDATE ls_connect_registrations SET
           last_revoked_by    = CASE WHEN revoked_at IS NULL OR ${changed}::boolean THEN ${by}::text ELSE last_revoked_by END,
           last_revoked_at    = CASE WHEN revoked_at IS NULL OR ${changed}::boolean THEN now() ELSE last_revoked_at END,
           last_revoke_reason = CASE WHEN revoked_at IS NULL OR ${reasonGiven}::boolean THEN ${reason}::text ELSE last_revoke_reason END,
           block_reconnect    = CASE WHEN ${block}::boolean THEN true ELSE block_reconnect END, -- one-way (N1)
           revoked_at         = COALESCE(revoked_at, now())
     WHERE registration_id = ${id}::uuid
       ${scope === null ? sql`` : sql`AND tenant_id::text = ANY(${scope})`}
     RETURNING block_reconnect, revoked_at, last_revoked_by, last_revoke_reason, last_revoked_at`;
  const r = rows[0];
  return r
    ? {
        blockReconnect: r.block_reconnect === true,
        revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
        revokedBy: (r.last_revoked_by as string | null) ?? null,
        revokeReason: (r.last_revoke_reason as string | null) ?? null,
        lastRevokedAt: r.last_revoked_at ? iso(r.last_revoked_at) : null,
      }
    : undefined;
}

// ClaudeCode 2026-12-14 — RECONNECT. The record Reconnect decides on: who the
// registration is for, which tenant, its validity, and whether it was hard-revoked.
export interface ReconnectRecord {
  registrationId: string;
  tenantId: string;
  intendedEmail: string | null;
  revokedAt: string | null;
  expiresAt: string | null;
  blockReconnect: boolean;
}

export async function getReconnectRecord(id: string): Promise<ReconnectRecord | undefined> {
  if (!isRegistrationId(id)) return undefined;
  const rows = await sql`
    SELECT registration_id::text AS registration_id, tenant_id::text AS tenant_id,
           intended_email, revoked_at, expires_at, block_reconnect
      FROM ls_connect_registrations
     WHERE registration_id = ${id}::uuid
  `;
  const r = rows[0];
  if (!r) return undefined;
  return {
    registrationId: r.registration_id as string,
    tenantId: r.tenant_id as string,
    intendedEmail: (r.intended_email as string | null) ?? null,
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    expiresAt: r.expires_at ? iso(r.expires_at) : null,
    blockReconnect: r.block_reconnect === true,
  };
}

/** ClaudeCode 2026-12-14 — turn the SAME registration back on, so the folder's
 *  `.mcp.json` keeps working unchanged. One statement, so it is atomic:
 *    - revoked_at is cleared;
 *    - an expiry that has passed is renewed for the registration's original
 *      lifetime (at least one day); a future or absent expiry is left alone;
 *    - every refresh token issued under the registration BEFORE the revive is
 *      revoked, so a revive never brings back a token someone else held. The
 *      sign-in that follows issues fresh ones.
 *  A hard-revoked row (block_reconnect) is never touched — that guard is in the
 *  WHERE clause, so a block set between the check and this write still wins. */
export async function reviveRegistration(id: string): Promise<boolean> {
  if (!isRegistrationId(id)) return false;
  const rows = await sql`
    WITH r AS (
      UPDATE ls_connect_registrations
         SET revoked_at = NULL,     -- last_revoked_* are deliberately kept (review item 2)
             expires_at = CASE WHEN expires_at IS NOT NULL AND expires_at <= now()
                               THEN now() + GREATEST(expires_at - created_at, interval '1 day')
                               ELSE expires_at END
       WHERE registration_id = ${id}::uuid AND block_reconnect IS NOT TRUE
       RETURNING registration_id
    ), t AS (
      UPDATE ls_connect_tokens SET revoked_at = now()
       WHERE registration_id IN (SELECT registration_id FROM r)
         AND (revoked_at IS NULL OR revoked_at > now())
       RETURNING 1
    )
    SELECT (SELECT count(*) FROM r)::int AS n, (SELECT count(*) FROM t)::int AS tokens
  `;
  return Number(rows[0]?.n ?? 0) > 0;
}

export async function listRegistrations(tenantIds: string[]): Promise<Registration[]> {
  if (tenantIds.length === 0) return [];
  const rows = await sql`
    SELECT registration_id::text AS registration_id, tenant_id::text AS tenant_id,
           session_label, folder_label, created_by_user, intended_email,
           created_at, expires_at, revoked_at, last_used_at,
           last_revoked_by, last_revoke_reason, last_revoked_at
      FROM ls_connect_registrations
     WHERE tenant_id::text = ANY(${tenantIds})
     ORDER BY created_at DESC
  `;
  return rows.map((r) => ({
    registrationId: r.registration_id as string,
    tenantId: r.tenant_id as string,
    sessionLabel: (r.session_label as string) ?? '',
    folderLabel: (r.folder_label as string | null) ?? null,
    createdByUser: (r.created_by_user as string | null) ?? null,
    intendedEmail: (r.intended_email as string | null) ?? null,
    createdAt: iso(r.created_at),
    expiresAt: r.expires_at ? iso(r.expires_at) : null,
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    lastUsedAt: r.last_used_at ? iso(r.last_used_at) : null,
    revokedBy: (r.last_revoked_by as string | null) ?? null, // ClaudeCode 2026-12-14
    revokeReason: (r.last_revoke_reason as string | null) ?? null,
    lastRevokedAt: r.last_revoked_at ? iso(r.last_revoked_at) : null,
  }));
}

/** Stamped when a token is actually issued under the registration — the "is this
 *  connection still in use?" column in the Admin list. Best-effort by design: a
 *  failure here must never break a sign-in that already succeeded. */
export async function touchRegistration(id: string): Promise<void> {
  if (!isRegistrationId(id)) return;
  try {
    await sql`UPDATE ls_connect_registrations SET last_used_at = now() WHERE registration_id = ${id}::uuid`;
  } catch {
    /* non-fatal */
  }
}

function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}
