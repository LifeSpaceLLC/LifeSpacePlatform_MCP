// ClaudeCode 2026-08-19 01:36 PM PDT
// -- ClaudeCode: the management + summary API for connection registrations.
//
//   GET  /connect/v1/registrations/:id/summary  — PUBLIC, non-secret. The same
//        facts the sign-in page renders, as JSON, so a session can print the
//        verified summary next to the link instead of handing over a bare URL.
//   GET  /connect/v1/registrations              — admin: list this tenant's
//   POST /connect/v1/registrations              — admin: register a connection
//        (optional `intended_email` — the ONE account the sign-in page names;
//         defaults to the caller)
//   POST /connect/v1/registrations/:id/revoke   — admin: revoke one
//        (optional `block_reconnect: true` — a HARD revoke: the Reconnect button
//         on the sign-in page is refused for it. ClaudeCode 2026-12-14)
//        (optional `reason` — free text, stored with the caller's address as
//         revoked_by / revoke_reason; shown in the admin list only)
//
// Auth on the three admin routes is a Trust JWT verified locally with Trust's
// public key — the same verification `verifyAccessToken` already does for /mcp.
// Connect mints nothing and asks Trust for nothing here.
import type { Express, Request, Response } from 'express';
import { gateToken, clipForLog } from './token-gate.js'; // -- ClaudeCode 2026-11-28 (H1) + shared log cleaner
import express from 'express';
import jwt from 'jsonwebtoken';
import { trustPublicKey } from './trust.js';
import { getSubtreeIds } from './tenants.js';
import { ADMIN_ROLES } from './memberships.js'; // ClaudeCode 2026-12-14 — one list, shared with Reconnect
import {
  createRegistration, listRegistrations, registrationSummary, revokeRegistration, publicSummary,
  isRegistrationId, resourceUrl, authorizeUrlFor,
} from './registrations.js';
import type { RegistrationSummary, PublicRegistrationSummary } from './registrations.js';

export interface Caller {
  email: string;
  tenantId: string;
  role: string;
  isPlatformAdmin: boolean;
}

// Only an admin of a tenant may register or revoke a connection for it — a
// registration is a standing statement about which tenant a folder connects to,
// so it is exactly as privileged as granting a seat.
// ClaudeCode 2026-12-14 — ADMIN_ROLES now lives in memberships.ts so the Reconnect
// check (oauth-provider → reconnect.ts) reads the very same list.

function authenticate(req: Request): Caller | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return undefined;
  let claims: Record<string, unknown>;
  try {
    claims = jwt.verify(header.slice(7), trustPublicKey(), { algorithms: ['RS256'] }) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  // -- ClaudeCode 2026-11-28 (security H1): record every accepted token; refuse only with the switch on.
  if (gateToken('registrations_api', claims, req)) return undefined; // -- H1: record; refuse only in strict mode
  const role = typeof claims.role === 'string' ? claims.role : '';
  const scopes = Array.isArray(claims.scopes) ? (claims.scopes as string[]) : [];
  return {
    email: typeof claims.email === 'string' ? claims.email : '',
    tenantId: typeof claims.tenant_id === 'string' ? claims.tenant_id : '',
    role,
    isPlatformAdmin: role === 'super_admin' || scopes.includes('admin'),
  };
}

function requireAdmin(req: Request, res: Response): Caller | undefined {
  const caller = authenticate(req);
  if (!caller) {
    res.status(401).json({ error: 'A LifeSpace access token is required' });
    return undefined;
  }
  if (!ADMIN_ROLES.has(caller.role) && !caller.isPlatformAdmin) {
    res.status(403).json({ error: 'Only a tenant administrator can manage connection registrations' });
    return undefined;
  }
  return caller;
}

/** -- ClaudeCode 2026-11-28 (B2): the full summary for an administrator whose scope (own
 *  tenant + subtree, the same rule as list/revoke) holds the registration's tenant; the
 *  public view for everyone else, including a bad or missing token. */
// -- ClaudeCode 2026-11-28 (security H2): every read of a registration's FULL record (the seat roster
// and intended account) leaves one line: who read it, for which tenant and registration, from where.
// -- ClaudeCode 2026-11-28 (H2 review follow-up): the same cleaner as token-gate.ts (also strips U+2028 / U+2029).
const clipLog = (v: unknown, n = 120): string | null => clipForLog(v, n);
// -- ClaudeCode 2026-11-28 (H2 review): the address is req.ip with trust proxy true (left-most entry).
export function recordFullRead(
  req: Pick<Request, 'headers'> & { ip?: string },
  caller: Caller,
  full: RegistrationSummary,
  via: 'summary' | 'revoke' = 'summary',
  // ClaudeCode 2026-12-14 (review item 2) — the revoke line also carries the reason and the block flag.
  revoke?: { blockReconnect: boolean; reason: string | null },
): void {
  console.log(JSON.stringify({
    event: 'connect_registration_full_read',
    caller_email: clipLog(caller.email, 254),
    caller_role: clipLog(caller.role, 30),
    tenant_id: clipLog(full.tenant?.id, 64),
    registration_id: clipLog((full as { registration_id?: string }).registration_id, 64),
    via,
    ...(revoke ? { block_reconnect: revoke.blockReconnect, revoke_reason: clipLog(revoke.reason, 500) } : {}),
    client_addr: clipLog(req.ip, 64),
    ua: clipLog(req.headers['user-agent'], 160),
  }));
}

export async function summaryForRequest(
  req: Pick<Request, 'headers'> & { ip?: string },
  full: RegistrationSummary,
  scopeOf: (caller: Caller) => Promise<string[]> = callerScope,
): Promise<RegistrationSummary | PublicRegistrationSummary> {
  const caller = authenticate(req as Request);
  if (caller && full.tenant && (ADMIN_ROLES.has(caller.role) || caller.isPlatformAdmin)) {
    try {
      if ((await scopeOf(caller)).includes(full.tenant.id)) {
        recordFullRead(req, caller, full); // -- ClaudeCode 2026-11-28 (security H2)
        return full;
      }
    } catch { /* fall through to the public view */ }
  }
  return publicSummary(full);
}

/** The tenants this caller may register a connection for: their own tenant and
 *  everything beneath it. A platform admin is still resolved through the same
 *  subtree call — from the LSP root that is the whole tree, which is correct. */
async function callerScope(caller: Caller): Promise<string[]> {
  if (!caller.tenantId) return [];
  const ids = await getSubtreeIds(caller.tenantId);
  return Array.from(ids);
}

function shape(r: Awaited<ReturnType<typeof listRegistrations>>[number]) {
  return {
    registration_id: r.registrationId,
    tenant_id: r.tenantId,
    session_label: r.sessionLabel,
    folder_label: r.folderLabel,
    created_by_user: r.createdByUser,
    intended_email: r.intendedEmail,
    created_at: r.createdAt,
    expires_at: r.expiresAt,
    revoked_at: r.revokedAt,
    revoked_by: r.revokedBy ?? null,       // ClaudeCode 2026-12-14 — admin list only
    revoke_reason: r.revokeReason ?? null,
    last_revoked_at: r.lastRevokedAt ?? null, // survives a Reconnect revive
    last_used_at: r.lastUsedAt,
    resource_url: resourceUrl(r.registrationId),
    sign_in_url: authorizeUrlFor(r.registrationId),
  };
}

/** -- ClaudeCode 2026-11-28 (D3): the database read is passed in so the route itself (headers
 *  included) can be tested without a database. Production passes nothing. */
export interface RegistrationsApiDeps {
  registrationSummary: typeof registrationSummary;
  scopeOf: (caller: Caller) => Promise<string[]>;
  /** ClaudeCode 2026-12-14 — passed in by tests only. */
  revokeRegistration: typeof revokeRegistration;
  listRegistrations: typeof listRegistrations;
}

export function mountRegistrationsApi(app: Express, deps: Partial<RegistrationsApiDeps> = {}): void {
  const summaryOf = deps.registrationSummary ?? registrationSummary;
  const scopeOf = deps.scopeOf ?? callerScope;
  const revoke = deps.revokeRegistration ?? revokeRegistration; // ClaudeCode 2026-12-14
  const list = deps.listRegistrations ?? listRegistrations;
  const json = express.json();

  // PUBLIC, but minimal. -- ClaudeCode 2026-11-28 (security, order B2): anyone gets the
  // labels, the tenant name, the status and the two links (what /lsp-auth prints beside the
  // sign-in link). The seat roster, the intended account and the rest of the record go only
  // to a signed-in administrator of that tenant (or of a tenant above it).
  app.get('/connect/v1/registrations/:id/summary', async (req, res) => {
    const id = String(req.params.id ?? '');
    if (!isRegistrationId(id)) {
      res.status(400).json({ error: 'Not a registration id' });
      return;
    }
    try {
      const full = await summaryOf(id);
      res.set('Cache-Control', 'no-store').set('Vary', 'Authorization');
      res.json(await summaryForRequest(req, full, scopeOf));
    } catch {
      res.status(500).json({ error: 'Could not read the registration' });
    }
  });

  app.get('/connect/v1/registrations', async (req, res) => {
    const caller = requireAdmin(req, res);
    if (!caller) return;
    try {
      const scope = await scopeOf(caller);
      res.json({ registrations: (await list(scope)).map(shape) });
    } catch {
      res.status(500).json({ error: 'Could not list registrations' });
    }
  });

  app.post('/connect/v1/registrations', json, async (req, res) => {
    const caller = requireAdmin(req, res);
    if (!caller) return;
    // snake_case bodies — platform convention (PREFLIGHT: camelCase silently drops).
    const body = (req.body ?? {}) as Record<string, unknown>;
    const tenantId = typeof body.tenant_id === 'string' && body.tenant_id ? body.tenant_id : caller.tenantId;
    const sessionLabel = typeof body.session_label === 'string' ? body.session_label.trim() : '';
    const folderLabel = typeof body.folder_label === 'string' ? body.folder_label.trim() : '';
    const expiresAt = typeof body.expires_at === 'string' && body.expires_at ? new Date(body.expires_at) : null;
    // ClaudeCode 2026-08-21 — the ONE person this link is for. Optional; defaults
    // to the admin creating it, which is right for the overwhelmingly common case
    // (an admin registering their own folder).
    const intendedEmail = typeof body.intended_email === 'string' && body.intended_email.trim()
      ? body.intended_email.trim().toLowerCase()
      : (caller.email || null);

    if (!sessionLabel) {
      res.status(400).json({ error: 'session_label is required — it is what the sign-in page will show' });
      return;
    }
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      res.status(400).json({ error: 'expires_at must be an ISO timestamp' });
      return;
    }
    try {
      const scope = await callerScope(caller);
      if (!scope.includes(tenantId)) {
        res.status(403).json({ error: 'You can only register a connection for your own tenant or one beneath it' });
        return;
      }
      const reg = await createRegistration({
        tenantId,
        sessionLabel,
        folderLabel: folderLabel || null,
        createdByUser: caller.email || null,
        intendedEmail,
        expiresAt,
      });
      res.status(201).json(shape(reg));
    } catch {
      res.status(500).json({ error: 'Could not create the registration' });
    }
  });

  app.post('/connect/v1/registrations/:id/revoke', json, async (req, res) => {
    const caller = requireAdmin(req, res);
    if (!caller) return;
    const id = String(req.params.id ?? '');
    if (!isRegistrationId(id)) {
      res.status(400).json({ error: 'Not a registration id' });
      return;
    }
    // ClaudeCode 2026-12-14 — optional HARD revoke. Absent = false = the intended
    // admin may turn the connection back on with one sign-in (Reconnect). A soft
    // revoke never clears a block set earlier.
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.block_reconnect !== undefined && typeof body.block_reconnect !== 'boolean') {
      res.status(400).json({ error: 'block_reconnect must be true or false' });
      return;
    }
    const blockReconnect = body.block_reconnect === true;
    // ClaudeCode 2026-12-14 — optional reason, stored with who revoked it.
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
      res.status(400).json({ error: 'reason must be text' });
      return;
    }
    const reasonText = typeof body.reason === 'string' ? body.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500) : '';
    try {
      const done = await revoke(id, await scopeOf(caller), {
        blockReconnect: body.block_reconnect === undefined ? undefined : blockReconnect, // absent = leave as is; false never unblocks (one-way, N1)
        revokedBy: caller.email || null,
        reason: reasonText || null,
      });
      if (!done) {
        res.status(404).json({ error: 'No such registration in your tenant' });
        return;
      }
      // -- ClaudeCode 2026-11-28 (H2 review): the revoke answer is the FULL record (seat roster) — record it too.
      const fullAfter = await summaryOf(id);
      recordFullRead(req, caller, fullAfter, 'revoke', { blockReconnect: done.blockReconnect, reason: done.revokeReason });
      res.json({ // ClaudeCode 2026-12-14 — the admin's own answer; never the public summary
        ...fullAfter,
        block_reconnect: done.blockReconnect,
        revoked_by: done.revokedBy,
        revoke_reason: done.revokeReason,
        last_revoked_at: done.lastRevokedAt,
      });
    } catch {
      res.status(500).json({ error: 'Could not revoke the registration' });
    }
  });
}
