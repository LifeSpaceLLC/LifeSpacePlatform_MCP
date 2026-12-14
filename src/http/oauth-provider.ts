// -- ClaudeCode (2026-07-08): LifeSpace Connect OAuth 2.1 provider. Implements
// the MCP SDK's OAuthServerProvider — the SDK's mcpAuthRouter mounts the
// well-known metadata + /authorize + /token + /register(DCR) + /revoke routes on
// top of this. Connect is the authorization-server FACADE; Trust is the identity
// (SSO) and the SOLE JWT issuer (via the /v1/mint seam).
//
// Flow: /authorize → stash pending + set connect_txn cookie → redirect into
// Trust SSO → Trust returns ?sso_code to /oauth/trust/callback → we exchange it
// for the verified identity, issue our own auth code → /token mints a 1h Trust
// JWT + issues an opaque 30d refresh token.
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
// -- ClaudeCode (2026-07-09): typed OAuth errors so the SDK token handler emits
// the spec's 400 invalid_grant / 401 invalid_token instead of a generic 500.
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { sql, sha256, jsonb } from './db.js';
import { ssoStartUrl, exchangeSsoCode, mintAccessToken, trustPublicKey, type TrustIdentity } from './trust.js';
import { getSubtreeIds, renderConsent, renderMessage, tenantName, type TenantNode } from './tenants.js';
// ClaudeCode 2026-08-13 02:08 PM PDT — the picker's list is now built from ALL of
// the identity's role rows on the Connect app, not the single row Trust's SSO
// exchange happened to return. See memberships.ts for the bug this closes.
import {
  resolveMemberships, buildChoices, pickerNeeded, resolveGrantForChoice,
  // ClaudeCode 2026-08-21 — the ONE seat definition, shared with the page.
  hasSeatOnTenant,
  type Membership, type Grant,
} from './memberships.js';
// ClaudeCode 2026-08-06 10:55 AM PDT — the authorize interstitial ("page before
// the page") + its cancelled landing.
import { renderInterstitial, renderCancelled, renderSeatRefused, describeOrigin, clean, LABEL_MAX, HINT_MAX } from './interstitial.js';
// ClaudeCode 2026-08-19 12:58 PM PDT — connection registrations: the server-side
// record that makes the sign-in page verifiable, and the tenant lock that follows
// from it. See registrations.ts.
import {
  getRegistration, statusOf, registrationSummary, registrationIdFromPath,
  authorizeUrlFor, touchRegistration, isRegistrationId,
  type Registration, type RegistrationSummary,
} from './registrations.js';
// ClaudeCode 2026-08-06 05:33 PM PDT — in-flight OAuth transactions are now
// DURABLE (Postgres) instead of process-local Maps. See txn-store.ts for the
// outage this fixes.
import { txnStore } from './txn-store.js';
// ClaudeCode 2026-12-14 — Reconnect: a revoked/expired registration turned back
// on with one sign-in. See reconnect.ts for the whole rule.
import {
  attemptReconnect, recordReconnect, renderReconnectPage, renderReconnectRefused, renderReconnected,
  RECONNECT_REFUSED_STATUS,
} from './reconnect.js';
import { clientAddress } from './token-gate.js';

const ACCESS_TTL_SECONDS = 60 * 60; // 1h — bounds a revoked user's window (spec check #5)
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30d rolling
// ClaudeCode 2026-08-21 — how long a rotated-away refresh token stays valid. Must
// comfortably exceed the access-token life (1 h) so every sibling process gets at
// least one refresh cycle to adopt the new token; 24 h also covers a laptop lid.
const ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000;
const AUTH_CODE_TTL_MS = 60 * 1000; // 60s single-use auth code
const PENDING_TTL_MS = 10 * 60 * 1000; // 10min to complete SSO
const REFRESH_PREFIX = 'lsc_';
// ClaudeCode 2026-12-14 (review item 6) — `__Host-` prefix: the browser only
// accepts it Secure, Path=/ and with no Domain, so no sibling subdomain can plant
// or overwrite the sign-in transaction cookie.
const TXN_COOKIE = '__Host-connect_txn';
const TXN_COOKIE_PATH = '/';

interface PendingAuthorization {
  clientId: string;
  clientName?: string; // ClaudeCode 2026-08-06: shown on the interstitial + picker
  // ClaudeCode 2026-08-06 11:25 AM PDT — optional self-description supplied by the
  // caller on /authorize (?label=, ?tenant_hint=). UNVERIFIED and untrusted: shown
  // as "what this request says about itself", and the hint only ever PRESELECTS a
  // radio the person still has to confirm. It can never widen access.
  label?: string;
  tenantHint?: string;
  redirectUri: string; // the MCP client's redirect_uri
  state?: string;
  codeChallenge: string;
  resource?: string;
  // ClaudeCode 2026-08-19 12:58 PM PDT — the registration this sign-in belongs to,
  // resolved from the /authorize/r/<id> path (or an RFC 8707 `resource` naming
  // /mcp/r/<id>). NOT a query param the caller typed: the client only knows this
  // id because it discovered our metadata from the resource URL in .mcp.json.
  // Absent = legacy unregistered connection, which still works.
  registrationId?: string;
  // ClaudeCode 2026-12-14 — RECONNECT state.
  //   reconnectState — the CSRF value the Reconnect form must echo back; set only
  //                    when the page rendered was the Reconnect page.
  //   reconnect      — set by a valid Reconnect POST: the callback runs the
  //                    reconnect check before the normal registered sign-in.
  //   reconnectOnly  — this transaction came from the /start/r/<id> page and has
  //                    NO waiting MCP client (no redirect_uri): it can only ever
  //                    revive, never issue a code.
  reconnectState?: string;
  reconnect?: boolean;
  reconnectOnly?: boolean;
  // ClaudeCode 2026-12-14 (review item 1) — the /authorize/r/<id>?… request this
  // transaction came from. After a revive the browser is sent BACK to it, so the
  // person sees the normal registered sign-in page (which names where the code
  // goes) and confirms with Continue. No code is issued straight from a revive.
  authorizePath?: string;
  expiresAt: number;
}

// ClaudeCode 2026-08-06 05:34 PM PDT — the authorize→SSO→callback correlation
// USED to be a seconds-long transient held in a process-local Map (mirroring
// Trust's own pendingStates). The authorize interstitial ended that: the window
// now spans the person reading a page plus a full Google sign-in, so a redeploy
// or restart inside it silently destroyed the request and the callback had no
// redirect_uri left to report the failure to. It lives in Postgres now — the
// cookie still carries the key, the row carries the request. See txn-store.ts.

// -- ClaudeCode (2026-07-09, G1 security fix): between SSO and the auth code, an
// admin picks a tenant. This holds the (verified, server-side) identity + the
// originating client request while the consent page is shown. Keyed by an opaque
// consentId carried in the form; identity is NEVER trusted from the client.
interface ConsentPending {
  clientId: string;
  clientName?: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  resource?: string;
  identity: TrustIdentity;
  homeTenant: string;
  // ClaudeCode 2026-08-13 02:10 PM PDT — the identity's full membership set and
  // the exact tenant ids offered on the page, captured SERVER-SIDE when the
  // picker was rendered. The POST is validated against this list, so a posted
  // tenant id can never widen the choice beyond what was actually offered.
  memberships?: Membership[];
  choiceIds?: string[];
  registrationId?: string; // ClaudeCode 2026-08-19: carried onto the issued code row
  expiresAt: number;
}
// ClaudeCode 2026-08-06 05:34 PM PDT — consent state is durable too. An admin
// staring at the tenant picker across a redeploy used to lose the whole sign-in.

// ClaudeCode 2026-08-06 11:28 AM PDT — a tenant_hint may be a uuid or a name.
// If it is a uuid we can resolve, show the NAME (a uuid tells a person nothing);
// otherwise show exactly what was sent. Resolution is display-only — it grants
// nothing, and an unresolvable hint is not an error.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function displayHint(hint?: string): Promise<string | undefined> {
  if (!hint) return undefined;
  if (!UUID_RE.test(hint)) return hint;
  try {
    const name = await tenantName(hint);
    return name && name !== hint.slice(0, 8) ? name : hint;
  } catch {
    return hint;
  }
}

// Match a hint against the tenants this person can actually choose. Exact uuid,
// else case-insensitive name match. No match = no preselection, nothing else.
function resolveHintToTenant(hint: string | undefined, tree: TenantNode[]): string | undefined {
  if (!hint) return undefined;
  const h = hint.trim().toLowerCase();
  const byId = tree.find((t) => t.id.toLowerCase() === h);
  if (byId) return byId.id;
  return tree.find((t) => t.name.trim().toLowerCase() === h)?.id;
}

function connectBaseUrl(): string {
  return process.env.CONNECT_BASE_URL ?? 'https://connect.lifespace.com';
}

function trustCallbackUri(): string {
  return `${connectBaseUrl()}/oauth/trust/callback`;
}

// ---------------------------------------------------------------------------
// Clients store (Dynamic Client Registration)
// ---------------------------------------------------------------------------
// -- ClaudeCode: Clients are tenant-LESS (spec D9) — registration precedes any
// user identity. The secret is stored HASHED. Claude/Cowork connectors register
// as public clients (token_endpoint_auth_method 'none') + PKCE, which the SDK
// enforces on every token exchange, so we treat all clients as public-effective
// at the token endpoint (we never return a plaintext secret to compare).
class ConnectClientsStore implements OAuthRegisteredClientsStore {
  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const rows = await sql`SELECT * FROM ls_connect_clients WHERE client_id = ${clientId}`;
    const r = rows[0];
    if (!r) return undefined;
    return {
      client_id: r.client_id,
      client_id_issued_at: r.client_id_issued_at ?? undefined,
      // Public-effective: no plaintext secret is ever surfaced (hash at rest).
      redirect_uris: r.redirect_uris ?? [],
      grant_types: r.grant_types ?? [],
      response_types: r.response_types ?? [],
      token_endpoint_auth_method: r.token_endpoint_auth_method ?? 'none',
      client_name: r.client_name ?? undefined,
      scope: r.scope ?? undefined,
    } as OAuthClientInformationFull;
  }

  async registerClient(client: OAuthClientInformationFull): Promise<OAuthClientInformationFull> {
    const secretHash = client.client_secret ? sha256(client.client_secret) : null;
    await sql`
      INSERT INTO ls_connect_clients (
        client_id, client_name, redirect_uris, grant_types, response_types,
        token_endpoint_auth_method, scope, secret_hash,
        client_id_issued_at, client_secret_expires_at, metadata
      ) VALUES (
        ${client.client_id},
        ${client.client_name ?? null},
        ${jsonb(client.redirect_uris ?? [])},
        ${jsonb(client.grant_types ?? [])},
        ${jsonb(client.response_types ?? [])},
        ${client.token_endpoint_auth_method ?? 'none'},
        ${client.scope ?? null},
        ${secretHash},
        ${client.client_id_issued_at ?? null},
        ${client.client_secret_expires_at ?? null},
        ${jsonb(client as unknown as Record<string, unknown>)}
      )
      ON CONFLICT (client_id) DO NOTHING
    `;
    return client;
  }
}

export class ConnectOAuthProvider implements OAuthServerProvider {
  readonly clientsStore = new ConnectClientsStore();

  // Step 1 — the MCP client hit /authorize. Stash the request, drop a cookie, and
  // RENDER THE INTERSTITIAL. ClaudeCode 2026-08-06 10:56 AM PDT: this used to 302
  // straight into Google, which lands a context-free account chooser in whatever
  // Chrome profile happened to be frontmost — no statement of which tool asked or
  // which tenant is involved. Now nothing leaves this origin until the person
  // clicks Continue. The OAuth parameters never travel through the page: they stay
  // in the server-side `pending` entry keyed by the HttpOnly connect_txn cookie,
  // so Continue cannot drop or mangle them.
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    // The SDK ignores unknown query params, so read the caller's optional
    // self-description straight off the request and sanitize it here, once.
    const q = ((res.req as Request | undefined)?.query ?? {}) as Record<string, unknown>;
    const label = clean(typeof q.label === 'string' ? q.label : undefined, LABEL_MAX);
    const tenantHint = clean(typeof q.tenant_hint === 'string' ? q.tenant_hint : undefined, HINT_MAX);
    // ClaudeCode 2026-08-19 01:05 PM PDT — WHICH REGISTRATION IS THIS? Two honest
    // sources, both structural rather than caller-typed:
    //   1. the path we were reached on — /authorize/r/<id>, which the client only
    //      knows because it discovered it in the AS metadata for /mcp/r/<id>;
    //   2. RFC 8707 `resource`, when the client sends one naming /mcp/r/<id>.
    // A ?registration_id= query param is deliberately NOT accepted: the entire
    // point is that this id cannot be typed into the URL by the asking tool.
    const registrationId =
      registrationIdFromPath((res.req as Request | undefined)?.originalUrl)
      ?? registrationIdFromPath(params.resource?.href);
    const summary: RegistrationSummary | undefined = registrationId
      ? await registrationSummary(registrationId)
      : undefined;

    const txn = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + PENDING_TTL_MS;
    // ClaudeCode 2026-12-14 — a revoked or expired registration gets the Reconnect
    // page instead of a dead Continue button; its form must echo this value back.
    const dead = summary && (summary.status === 'revoked' || summary.status === 'expired')
      ? summary.status
      : undefined;
    const reconnectState = dead ? crypto.randomBytes(32).toString('hex') : undefined;
    // ClaudeCode 2026-08-06 05:36 PM PDT — persisted, not held in memory: this
    // row has to outlive a redeploy that lands while the person is at Google.
    await txnStore().put(txn, 'auth', {
      clientId: client.client_id,
      clientName: client.client_name,
      label,
      tenantHint,
      redirectUri: params.redirectUri,
      state: params.state,
      codeChallenge: params.codeChallenge,
      resource: params.resource?.href,
      registrationId,
      reconnectState,
      authorizePath: (res.req as Request | undefined)?.originalUrl,
      expiresAt,
    } satisfies PendingAuthorization, expiresAt);
    setTxnCookie(res, txn);
    // The copy-to-clipboard link is THIS authorize request, verbatim — pasting it
    // into another Chrome profile replays the same OAuth request there (fresh txn,
    // fresh cookie), which is exactly the "start in the right profile" escape.
    const originalUrl = (res.req as Request | undefined)?.originalUrl ?? '/authorize';
    if (dead && reconnectState) {
      // ClaudeCode 2026-12-14 — one sentence and a Reconnect button. Deliberately
      // NOT the interstitial: no tenant name, no labels, no account.
      res.type('html').send(renderReconnectPage({
        status: dead,
        action: '/oauth/reconnect',
        state: reconnectState,
        copyUrl: new URL(originalUrl, connectBaseUrl()).href,
        destination: describeOrigin(params.redirectUri), // review item 1
      }));
      return;
    }
    res.type('html').send(
      renderInterstitial({
        clientName: client.client_name ?? '',
        continueUrl: '/oauth/continue',
        cancelUrl: '/oauth/cancel',
        authorizeUrl: new URL(originalUrl, connectBaseUrl()).href,
        origin: describeOrigin(params.redirectUri),
        label,
        tenantHint: await displayHint(tenantHint),
        summary,
      }),
    );
  }

  // Step 1b — Continue clicked. The cookie identifies the held request; we simply
  // hand the browser to Trust's Google SSO, same as the old direct redirect.
  async handleContinue(req: Request, res: Response): Promise<void> {
    const txn = parseCookie(req.headers.cookie, TXN_COOKIE);
    // peek, not take — Continue must survive a back-button revisit.
    const pend = txn ? ((await txnStore().peek(txn, 'auth')) as PendingAuthorization | undefined) : undefined;
    // ClaudeCode 2026-12-14 — a start-page Reconnect transaction has no MCP client
    // behind it, so it can never take the Continue (code-issuing) path.
    if (!pend || pend.reconnectOnly) {
      res.status(400).type('html').send(renderMessage('Sign-in session expired', 'This sign-in window closed before it was used. Start the connection again from the tool that asked.'));
      return;
    }
    // ClaudeCode 2026-08-19 01:08 PM PDT — the page already hides Continue for a
    // revoked/expired registration; this is the server-side half of that gate, so
    // hand-typing /oauth/continue cannot walk past it. Re-read at click time, not
    // at render time: a registration revoked WHILE the page sat open is refused.
    if (pend.registrationId) {
      const status = statusOf(await getRegistration(pend.registrationId));
      if (status !== 'active') {
        await txnStore().drop(txn!);
        res.status(403).type('html').send(renderMessage(
          `This connection is ${status}`,
          `The connection registration for this sign-in is ${status}. No sign-in was started and no token was issued. Ask an administrator for a current connection address.`,
        ));
        return;
      }
    }
    res.redirect(302, ssoStartUrl(trustCallbackUri()));
  }

  // ClaudeCode 2026-12-14 — Step 1d — Reconnect clicked (POST /oauth/reconnect).
  // CSRF: the HttpOnly, SameSite=Lax connect_txn cookie is not sent on a
  // cross-site POST, AND the form must echo the reconnect_state value that was
  // stored with this transaction when the page was rendered (compared in constant
  // time). Both must hold. Then the transaction is marked `reconnect` and the
  // browser goes through the SAME Trust Google sign-in as Continue.
  async handleReconnect(req: Request, res: Response): Promise<void> {
    const txn = parseCookie(req.headers.cookie, TXN_COOKIE);
    const pend = txn ? ((await txnStore().peek(txn, 'auth')) as PendingAuthorization | undefined) : undefined;
    const via = pend?.reconnectOnly ? 'start' : 'authorize';
    if (!txn || !pend) {
      recordReconnect({ registrationId: null, email: null, result: 'refused', reason: 'no_transaction', clientAddr: clientAddress(req), ua: userAgent(req), via });
      res.status(400).type('html').send(renderMessage('Sign-in session expired', 'This sign-in window closed before it was used. Open the sign-in link again.'));
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const posted = typeof body.reconnect_state === 'string' ? body.reconnect_state : '';
    if (!pend.registrationId || !pend.reconnectState || !constantTimeEqual(posted, pend.reconnectState)) {
      recordReconnect({ registrationId: pend.registrationId, email: null, result: 'refused', reason: 'bad_state', clientAddr: clientAddress(req), ua: userAgent(req), via });
      res.status(RECONNECT_REFUSED_STATUS).type('html').send(renderReconnectRefused());
      return;
    }
    await txnStore().put(txn, 'auth', { ...pend, reconnect: true } satisfies PendingAuthorization, pend.expiresAt);
    res.redirect(303, ssoStartUrl(trustCallbackUri()));
  }

  // ClaudeCode 2026-12-14 — the /start/r/<id> page for a revoked or expired
  // registration. There is no MCP client waiting here, so the transaction carries
  // no redirect_uri and is marked reconnectOnly: after a successful revive the
  // person is told to go back to Claude; no code is ever issued from it.
  async renderStartReconnect(registrationId: string, status: 'revoked' | 'expired', res: Response, httpStatus = 410): Promise<void> {
    const txn = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + PENDING_TTL_MS;
    const reconnectState = crypto.randomBytes(32).toString('hex');
    await txnStore().put(txn, 'auth', {
      clientId: '',
      redirectUri: '',
      codeChallenge: '',
      registrationId,
      reconnectState,
      reconnectOnly: true,
      expiresAt,
    } satisfies PendingAuthorization, expiresAt);
    setTxnCookie(res, txn);
    res.status(httpStatus).type('html').send(renderReconnectPage({ status, action: '/oauth/reconnect', state: reconnectState }));
  }

  // Step 1c — Cancel clicked (from the interstitial or the tenant picker). Drop
  // everything we were holding and land on a terminal page. Deliberately NOT a
  // redirect back to the client: a refusal must not bounce into a new authorize.
  async handleCancel(req: Request, res: Response): Promise<void> {
    const txn = parseCookie(req.headers.cookie, TXN_COOKIE);
    if (txn) await txnStore().drop(txn);
    res.clearCookie(TXN_COOKIE, { path: TXN_COOKIE_PATH, secure: true });
    res.status(200).type('html').send(renderCancelled());
  }

  // Step 2 — Trust bounced back to /oauth/trust/callback?sso_code=… . This is a
  // plain Express handler (not part of the SDK provider surface). It closes the
  // loop: verify the SSO, issue OUR auth code, redirect to the MCP client.
  async handleTrustCallback(req: Request, res: Response): Promise<void> {
    const ssoError = typeof req.query.sso_error === 'string' ? req.query.sso_error : undefined;
    const ssoCode = typeof req.query.sso_code === 'string' ? req.query.sso_code : undefined;

    const txn = parseCookie(req.headers.cookie, TXN_COOKIE);
    // Single-use: the DELETE ... RETURNING consumes it atomically, so two
    // instances (or a double-fired callback) can never both claim it.
    const pend = txn ? ((await txnStore().take(txn, 'auth')) as PendingAuthorization | undefined) : undefined;
    res.clearCookie(TXN_COOKIE, { path: TXN_COOKIE_PATH, secure: true });

    if (!pend) {
      logCallbackFailure('held_authorize_request_not_found');
      res.status(400).type('html').send(renderMessage(
        'Sign-in session expired',
        'This sign-in took too long or was already completed. Start the connection again from the tool that asked.',
      ));
      return;
    }

    // ClaudeCode 2026-08-06 07:14 PM PDT — Trust refused the IDENTITY (no role
    // assignment for this address on the Connect app, or a domain block). This is
    // NOT something the calling tool can retry its way out of — a person has to be
    // granted access — so it gets a terminal page here, the same doctrine the
    // Cancel landing already follows ("a refusal must not bounce into a new
    // authorize"). Bouncing it back as a bare OAuth error was actively harmful:
    // mcp-remote drops error_description and renders the refusal as the useless
    // "Error: No authorization code received", which is what sent us hunting for a
    // code bug when the real answer was a missing grant.
    // ClaudeCode 2026-12-14 — a Reconnect sign-in that did not come back with a
    // usable identity: recorded, then the ONE refusal page whatever went wrong.
    if (pend.reconnect && (ssoError || !ssoCode)) {
      logCallbackFailure(ssoError ? 'identity_refused_by_trust' : 'no_sso_code_returned');
      recordReconnect({ registrationId: pend.registrationId, email: null, result: 'refused', reason: ssoError ? 'trust_refused' : 'no_sso_code', clientAddr: clientAddress(req), ua: userAgent(req), via: pend.reconnectOnly ? 'start' : 'authorize' });
      res.status(RECONNECT_REFUSED_STATUS).type('html').send(renderReconnectRefused());
      return;
    }
    // A start-page transaction that is not a Reconnect has no client to finish for.
    if (pend.reconnectOnly && !pend.reconnect) {
      res.status(400).type('html').send(renderMessage('Sign-in session expired', 'Open the sign-in link again.'));
      return;
    }
    if (ssoError) {
      logCallbackFailure('identity_refused_by_trust', ssoError);
      res.status(403).type('html').send(renderMessage(
        'This account does not have access',
        `${ssoError}. LifeSpace Connect refused the Google account you just signed in with. ` +
        'Either sign in again with an address that has been granted access to LifeSpace Connect, ' +
        'or ask an administrator to grant that address access. Nothing was connected.',
      ));
      return;
    }
    // The two below are technical/transient and the client CAN usefully retry, so
    // they keep the spec-shaped error redirect. Both are now logged — this whole
    // path used to fail in total silence, with nothing in Railway to look at.
    if (!ssoCode) {
      logCallbackFailure('no_sso_code_returned');
      res.redirect(302, errorRedirect(pend.redirectUri, 'access_denied', 'No sign-in code returned', pend.state));
      return;
    }

    let identity: TrustIdentity;
    try {
      identity = await exchangeSsoCode(ssoCode);
    } catch (err) {
      logCallbackFailure('sso_code_exchange_failed', err instanceof Error ? err.message : 'unknown');
      if (pend.reconnect) { // ClaudeCode 2026-12-14
        recordReconnect({ registrationId: pend.registrationId, email: null, result: 'error', reason: 'sso_exchange_failed', clientAddr: clientAddress(req), ua: userAgent(req), via: pend.reconnectOnly ? 'start' : 'authorize' });
        res.status(RECONNECT_REFUSED_STATUS).type('html').send(renderReconnectRefused());
        return;
      }
      res.redirect(302, errorRedirect(pend.redirectUri, 'access_denied', 'Sign-in verification failed', pend.state));
      return;
    }

    // ClaudeCode 2026-12-14 — RECONNECT. Decide before anything else is resolved:
    // the check needs only the verified address and the registration.
    if (pend.reconnect && pend.registrationId) {
      const outcome = await attemptReconnect(pend.registrationId, identity.email, {
        clientAddr: clientAddress(req),
        ua: userAgent(req),
        via: pend.reconnectOnly ? 'start' : 'authorize',
      });
      if (outcome.result !== 'revived' && outcome.result !== 'already_active') {
        res.status(RECONNECT_REFUSED_STATUS).type('html').send(renderReconnectRefused());
        return;
      }
      if (pend.reconnectOnly) {
        res.status(200).type('html').send(renderReconnected());
        return;
      }
      // ClaudeCode 2026-12-14 (review item 1, phishing) — NO code straight from a
      // revive. The Reconnect page was reached through a link anyone can send, and
      // the client behind it may belong to whoever sent it. So the browser goes back
      // to the SAME registered sign-in request, which now renders the normal page
      // naming the destination, and the person confirms it with Continue as usual.
      const back = safeAuthorizePath(pend.authorizePath, pend.registrationId);
      if (!back) {
        res.status(200).type('html').send(renderReconnected());
        return;
      }
      res.redirect(303, back);
      return;
    }

    // -- ClaudeCode (2026-07-09, G1 security fix): tenant consent — the auth code
    // is issued only after the person chooses, so the token is scoped to the
    // CHOSEN tenant instead of silently minting at the role's home.
    //
    // ClaudeCode 2026-08-13 02:14 PM PDT — the gate is now MEMBERSHIP COUNT, not
    // role. It used to be `if (!isAdmin) → skip the picker`, on the assumption
    // that a role=user has exactly one tenant. That assumption is false: an
    // identity can hold several role rows on the app (one person held
    // user@<a customer tenant> AND user@<its child tenant>), and the old gate handed
    // those people whichever row Trust's SSO exchange happened to return — no
    // page, no choice, no way to tell it had happened. Now the choice list is the
    // union of every membership (plus descendants of the admin ones), and ANY
    // identity with ≥2 tenants to choose between gets the picker.
    const homeTenant = identity.tenant_id || '';
    const memberships = await resolveMemberships(identity.email);
    const tree = await buildChoices(memberships);

    // ClaudeCode 2026-08-19 01:14 PM PDT — REGISTERED CONNECTION → NO PICKER, NO
    // FALLBACK. When the sign-in arrived through /authorize/r/<id>, the tenant was
    // decided by an administrator before anyone clicked anything, and the page the
    // person just read named it. So the picker is skipped entirely and the code is
    // issued for THAT tenant — or, if the account they signed in with holds no seat
    // there, nothing is issued at all.
    //
    // The silent-fallback branch is the one that has to die: on 08-06 an identity
    // that lacked a seat on the intended tenant was quietly connected to a
    // DIFFERENT tenant it did have, and a family session wrote personal notes into
    // a client tenant. A refusal has to look like a refusal.
    if (pend.registrationId) {
      await this.completeRegisteredSignIn(res, pend, identity, memberships);
      return;
    }

    if (!pickerNeeded(tree)) {
      // Nothing to choose. Keep the single tenant we know about — the membership
      // row if there is one, else the tenant Trust returned.
      const only = tree[0]?.id || homeTenant;
      await this.issueCodeAndRedirect(res, pend, identity,
        resolveGrantForChoice(memberships, only, identity));
      return;
    }

    const consentId = crypto.randomBytes(32).toString('hex');
    const consentExpiresAt = Date.now() + PENDING_TTL_MS;
    await txnStore().put(consentId, 'consent', {
      clientId: pend.clientId,
      clientName: pend.clientName,
      redirectUri: pend.redirectUri,
      state: pend.state,
      codeChallenge: pend.codeChallenge,
      resource: pend.resource,
      identity,
      homeTenant,
      memberships,
      choiceIds: tree.map((t) => t.id),
      expiresAt: consentExpiresAt,
    } satisfies ConsentPending, consentExpiresAt);
    // A tenant_hint that matches one of the tenants this person can choose
    // PRESELECTS that radio — it is still a confirmation, never an auto-submit.
    const preselect = resolveHintToTenant(pend.tenantHint, tree) ?? homeTenant;
    res.type('html').send(renderConsent(consentId, identity.email, preselect, tree, pend.clientName, pend.label, pend.tenantHint));
  }

  // Step 2b — the admin submitted the tenant picker. Validate the chosen tenant
  // is inside their subtree, then issue the auth code scoped to it.
  async handleConsent(req: Request, res: Response): Promise<void> {
    const body = (req.body ?? {}) as Record<string, string>;
    const consentId = typeof body.consent === 'string' ? body.consent : '';
    const chosen = typeof body.tenant_id === 'string' ? body.tenant_id.trim() : '';
    const cp = consentId ? ((await txnStore().take(consentId, 'consent')) as ConsentPending | undefined) : undefined;
    if (!cp) {
      res.status(400).type('html').send(renderMessage('Session expired', 'Your sign-in window closed. Please retry the connection.'));
      return;
    }

    // The chosen tenant must be one the page actually OFFERED. Never trust an
    // arbitrary posted tenant id.
    // ClaudeCode 2026-08-13 02:20 PM PDT — the check is against `choiceIds`, the
    // server-side list captured when the picker was rendered. It used to be
    // `getSubtreeIds(homeTenant)`, which was both too narrow (it rejected a
    // sibling membership the person legitimately holds) and tied to the one
    // tenant Trust's SSO exchange returned. Older consent rows written before
    // this deploy carry no choiceIds — those still fall back to the subtree test.
    const memberships = cp.memberships ?? [];
    let chosenTenant = cp.homeTenant;
    if (chosen && chosen !== cp.homeTenant) {
      const allowed = cp.choiceIds ? new Set(cp.choiceIds) : await getSubtreeIds(cp.homeTenant);
      if (!allowed.has(chosen)) {
        res.status(403).type('html').send(renderMessage('Not allowed', 'You can only connect to a tenant you were offered.'));
        return;
      }
      chosenTenant = chosen;
    }

    const pend: PendingAuthorization = {
      clientId: cp.clientId,
      redirectUri: cp.redirectUri,
      state: cp.state,
      codeChallenge: cp.codeChallenge,
      resource: cp.resource,
      registrationId: cp.registrationId,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    };
    await this.issueCodeAndRedirect(res, pend, cp.identity,
      resolveGrantForChoice(memberships, chosenTenant, cp.identity));
  }

  // ClaudeCode 2026-08-19 01:18 PM PDT — the registered-connection completion:
  // seat check against the REGISTERED tenant, then issue or hard-stop.
  private async completeRegisteredSignIn(
    res: Response,
    pend: PendingAuthorization,
    identity: TrustIdentity,
    memberships: Membership[],
  ): Promise<void> {
    const reg = await getRegistration(pend.registrationId!);
    const status = statusOf(reg);
    if (!reg || status !== 'active') {
      logCallbackFailure('registration_not_active', status);
      res.status(403).type('html').send(renderMessage(
        `This connection is ${status}`,
        `The connection registration for this sign-in is ${status}. No token was issued and nothing was connected.`,
      ));
      return;
    }

    // ClaudeCode 2026-08-21 — the seat test is `hasSeatOnTenant`, a port of
    // Trust's own `seatOnTenant` (device.ts, da184d7) and the SAME predicate the
    // page's "sign in with" line resolves through. It used to be
    // `reachable.some(t => t.id === reg.tenantId)`, where `reachable` came from
    // buildChoices(resolveMemberships(...)): built for a different question,
    // scoped to the Connect app alone, and subject to the exact-email collapse
    // that discards every `*@domain` grant. Connect was STRICTER than the door
    // Trust had already opened — it refused people Trust had just admitted.
    // A lookup FAILURE is distinguishable from "no seat": it renders an error,
    // never a refusal.
    let hasSeat: boolean;
    try {
      hasSeat = await hasSeatOnTenant(identity.email, reg.tenantId);
    } catch (err) {
      logCallbackFailure('seat_check_failed', err instanceof Error ? err.message : 'unknown');
      res.status(500).type('html').send(renderMessage(
        'Could not check this connection',
        'LifeSpace could not verify access for this connection right now. Nothing was connected. Please try again.',
      ));
      return;
    }
    if (!hasSeat) {
      logCallbackFailure('no_seat_on_registered_tenant');
      const name = await tenantName(reg.tenantId).catch(() => reg.tenantId.slice(0, 8));
      res.status(403).type('html').send(renderSeatRefused({
        email: identity.email,
        tenantName: name,
        // -- ClaudeCode 2026-11-28 (security, order D3): whoever reaches this page signed in with
        // an account that has NO seat here; it must not learn which account does.
        intendedEmail: null,
        retryUrl: authorizeUrlFor(reg.registrationId),
      }));
      return;
    }

    await this.issueCodeAndRedirect(res, pend, identity,
      resolveGrantForChoice(memberships, reg.tenantId, identity));
  }

  // Issue a single-use auth code carrying the verified identity + the CHOSEN
  // tenant, then 302 back to the MCP client.
  // ClaudeCode 2026-08-13 02:24 PM PDT — takes the whole GRANT now, not just a
  // tenant id. The row used to record `identity.role` / `identity.modules` — the
  // role and modules of whichever membership Trust's SSO exchange returned —
  // even when the person had chosen a DIFFERENT tenant, so a two-membership
  // identity got the other row's modules stamped on its session.
  private async issueCodeAndRedirect(
    res: Response,
    pend: PendingAuthorization,
    identity: TrustIdentity,
    grant: Grant,
  ): Promise<void> {
    const code = crypto.randomBytes(32).toString('hex');
    await sql`
      INSERT INTO ls_connect_codes (
        code_hash, client_id, tenant_id, user_id, user_email, role, modules,
        pkce_challenge, redirect_uri, client_state, resource, registration_id, expires_at
      ) VALUES (
        ${sha256(code)}, ${pend.clientId}, ${grant.tenantId || null}, ${identity.email},
        ${identity.email}, ${grant.role}, ${jsonb(grant.modules ?? [])},
        ${pend.codeChallenge}, ${pend.redirectUri}, ${pend.state ?? null}, ${pend.resource ?? null},
        ${pend.registrationId ?? null},
        ${new Date(Date.now() + AUTH_CODE_TTL_MS)}
      )
    `;
    const url = new URL(pend.redirectUri);
    url.searchParams.set('code', code);
    if (pend.state) url.searchParams.set('state', pend.state);
    res.redirect(302, url.href);
  }

  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const rows = await sql`SELECT pkce_challenge FROM ls_connect_codes WHERE code_hash = ${sha256(authorizationCode)}`;
    const r = rows[0];
    if (!r) throw new InvalidGrantError('unknown authorization code');
    return r.pkce_challenge as string;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<OAuthTokens> {
    const codeHash = sha256(authorizationCode);
    const rows = await sql`SELECT * FROM ls_connect_codes WHERE code_hash = ${codeHash}`;
    const r = rows[0];
    if (!r) throw new InvalidGrantError('unknown authorization code');
    if (r.client_id !== client.client_id) throw new InvalidGrantError('client mismatch');
    if (r.used) throw new InvalidGrantError('authorization code already used');
    if (new Date(r.expires_at).getTime() < Date.now()) throw new InvalidGrantError('authorization code expired');

    // Single-use: burn it now.
    await sql`UPDATE ls_connect_codes SET used = true WHERE code_hash = ${codeHash}`;

    // ClaudeCode 2026-08-19 01:24 PM PDT — a registration revoked between the
    // sign-in and this exchange stops here too. The window is seconds wide, but
    // "revoked means no token" should not depend on timing.
    const registrationId = (r.registration_id as string | null) ?? undefined;
    await assertRegistrationActive(registrationId);

    // The code row's tenant_id is the tenant the user picked at consent — mint
    // scoped to it (Trust down-scopes if it's a descendant of their home).
    const minted = await mintForChosenTenant(r.user_email as string, r.tenant_id as string);
    const refresh = await this.issueRefreshToken(client.client_id, {
      userId: r.user_id as string,
      email: r.user_email as string,
      tenantId: minted.tenant_id || (r.tenant_id as string),
      role: minted.role,
      modules: minted.modules,
      registrationId,
    });
    if (registrationId) await touchRegistration(registrationId);

    return {
      access_token: minted.token,
      token_type: 'bearer',
      expires_in: minted.expires_in,
      refresh_token: refresh,
      scope: minted.modules.join(' ') || undefined,
    };
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const tokenHash = sha256(refreshToken);
    const rows = await sql`SELECT * FROM ls_connect_tokens WHERE token_hash = ${tokenHash}`;
    const r = rows[0];
    if (!r) throw new InvalidGrantError('unknown refresh token');
    if (r.client_id !== client.client_id) throw new InvalidGrantError('client mismatch');
    // ClaudeCode 2026-08-21 — ROTATION OVERLAP. A rotated-away refresh token
    // stays usable until its `revoked_at` (set to now()+ROTATION_OVERLAP_MS on
    // rotation) instead of dying instantly. Why: Greg runs several Claude Code
    // windows in ONE folder; they share one mcp-remote token file; with instant
    // burn the second window to refresh got "revoked" → forced sign-in → which in
    // turn killed the first window's chain — a sign-in ping-pong all day (5+/day).
    // An admin/user revoke still sets revoked_at = now() → refused immediately.
    if (r.revoked_at && new Date(r.revoked_at).getTime() <= Date.now()) {
      throw new InvalidGrantError('refresh token revoked');
    }
    if (new Date(r.expires_at).getTime() < Date.now()) throw new InvalidGrantError('refresh token expired');

    // ClaudeCode 2026-08-19 01:26 PM PDT — revoking the REGISTRATION now kills the
    // connection the same way revoking the user does: the refresh is refused, and
    // the 1h access token is the whole remaining window. Without this, revoking in
    // Admin would only stop NEW sign-ins and leave a live connector running for 30
    // days.
    const registrationId = (r.registration_id as string | null) ?? undefined;
    await assertRegistrationActive(registrationId);

    // Re-mint from Trust — role/modules are re-resolved, so a revoked user hits
    // a 403 here and the session dies (spec acceptance check #5). Re-mint for the
    // SAME chosen tenant stored on the refresh row — never silently re-widen to
    // the user's home tenant (order G1 security fix).
    const minted = await mintForChosenTenant(r.user_email as string, r.tenant_id as string);

    // Rotate the refresh token (30d rolling): issue a new one; the old one keeps
    // working for ROTATION_OVERLAP_MS so sibling processes sharing the same token
    // file (several windows in one folder) can each pick up the rotation on
    // their own schedule without being thrown into a fresh sign-in.
    await sql`UPDATE ls_connect_tokens
                 SET revoked_at = LEAST(COALESCE(revoked_at, 'infinity'::timestamptz), now() + (${ROTATION_OVERLAP_MS} || ' milliseconds')::interval)
               WHERE token_hash = ${tokenHash}`;
    const refresh = await this.issueRefreshToken(client.client_id, {
      userId: r.user_id as string,
      email: r.user_email as string,
      tenantId: minted.tenant_id || (r.tenant_id as string),
      role: minted.role,
      modules: minted.modules,
      registrationId,
    });
    if (registrationId) await touchRegistration(registrationId);

    return {
      access_token: minted.token,
      token_type: 'bearer',
      expires_in: minted.expires_in,
      refresh_token: refresh,
      scope: minted.modules.join(' ') || undefined,
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let claims: Record<string, unknown>;
    try {
      claims = jwt.verify(token, trustPublicKey(), { algorithms: ['RS256'] }) as Record<string, unknown>;
    } catch {
      throw new InvalidTokenError('invalid or expired access token');
    }
    return {
      token,
      clientId: (claims.app_id as string) ?? 'lifespace-connect',
      scopes: Array.isArray(claims.modules) ? (claims.modules as string[]) : [],
      expiresAt: typeof claims.exp === 'number' ? claims.exp : undefined,
      extra: { claims },
    };
  }

  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    // Best-effort: only opaque refresh tokens live in our store; access tokens
    // are stateless Trust JWTs bounded by their 1h expiry.
    // ClaudeCode 2026-08-21: an explicit revoke is IMMEDIATE even for a token that
    // is inside its rotation-overlap window (revoked_at in the future).
    await sql`UPDATE ls_connect_tokens SET revoked_at = now() WHERE token_hash = ${sha256(request.token)} AND (revoked_at IS NULL OR revoked_at > now())`;
  }

  private async issueRefreshToken(
    clientId: string,
    who: { userId: string; email: string; tenantId: string; role: string; modules: string[]; registrationId?: string },
  ): Promise<string> {
    const raw = REFRESH_PREFIX + crypto.randomBytes(32).toString('hex');
    await sql`
      INSERT INTO ls_connect_tokens (
        token_hash, client_id, tenant_id, user_id, user_email, role, modules,
        registration_id, expires_at, last_used_at
      ) VALUES (
        ${sha256(raw)}, ${clientId}, ${who.tenantId || null}, ${who.userId}, ${who.email},
        ${who.role}, ${jsonb(who.modules)}, ${who.registrationId ?? null},
        ${new Date(Date.now() + REFRESH_TTL_MS)}, now()
      )
    `;
    return raw;
  }
}

// ClaudeCode 2026-08-06 07:16 PM PDT — every failure on the Trust return leg used
// to be swallowed silently, so a real outage left NOTHING in Railway to read and
// the only evidence was whatever the MCP client happened to print. One line per
// failure, reason-coded. Never logs the sso_code, the txn, or any token — only
// the branch that fired and a short human reason.
// ClaudeCode 2026-08-13 02:30 PM PDT — mint for the tenant the person CHOSE, and
// make a refusal legible.
//
// KNOWN UPSTREAM GAP (not fixable inside this repo — Trust owns it): Trust's
// /v1/mint resolves the caller's role row with an UNORDERED single-row select
// (Trust mint.ts resolveRole — `const [exact] = await db.select()…` with no
// ORDER BY / LIMIT, unlike auth.ts which orders by role rank then row id). For an
// identity holding SEVERAL rows on the app, which row that returns is Postgres
// heap order — it is why one person minted the parent tenant at 20:45 and
// the child tenant at 20:50 from identical sign-ins. When the row it picks is
// not the tenant the person chose, mint takes its cross-tenant branch and refuses
// a role=user with "Only admins may scope a connection to another tenant". Until
// Trust's resolveRole is chosen-tenant-aware, that refusal is reported honestly
// here as an OAuth invalid_grant with the reason on it, instead of surfacing as
// an opaque 500 from the token endpoint.
// ClaudeCode 2026-08-19 01:28 PM PDT — one gate, used at both token paths. A
// legacy (unregistered) connection has no id and is never blocked by it.
async function assertRegistrationActive(registrationId: string | undefined): Promise<void> {
  if (!registrationId || !isRegistrationId(registrationId)) return;
  const status = statusOf(await getRegistration(registrationId));
  if (status !== 'active') {
    throw new InvalidGrantError(`This connection registration is ${status}; no token can be issued for it.`);
  }
}

async function mintForChosenTenant(email: string, chosenTenant: string) {
  try {
    return await mintAccessToken(email, ACCESS_TTL_SECONDS, chosenTenant);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'mint failed';
    logCallbackFailure('mint_refused_for_chosen_tenant', msg);
    throw new InvalidGrantError(`Could not issue a token for the selected tenant: ${msg}`);
  }
}

function logCallbackFailure(reason: string, detail?: string): void {
  console.error(`[connect] trust-callback failed: ${reason}${detail ? ` — ${detail}` : ''}`);
}

// ClaudeCode 2026-12-14 — one place sets the transaction cookie (authorize page,
// start-page Reconnect). Path=/ as the __Host- prefix requires.
function setTxnCookie(res: Response, txn: string): void {
  res.cookie(TXN_COOKIE, txn, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax', // top-level GET hops send it; a cross-site POST does not
    path: TXN_COOKIE_PATH, // __Host- requires Path=/ and no Domain
    maxAge: PENDING_TTL_MS,
  });
}

function userAgent(req: Request): string | undefined {
  const ua = req.headers?.['user-agent'];
  return typeof ua === 'string' ? ua : undefined;
}

/** Only ever a same-origin /authorize/r/<this registration> path — never a URL. */
export function safeAuthorizePath(path: string | undefined, registrationId: string | undefined): string | undefined {
  if (!path || !registrationId) return undefined;
  if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) return undefined;
  return registrationIdFromPath(path) === registrationId.toLowerCase() && path.startsWith('/authorize/r/') ? path : undefined;
}

function constantTimeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// ---------------------------------------------------------------------------
function parseCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return undefined;
}

function errorRedirect(redirectUri: string, error: string, description: string, state?: string): string {
  const u = new URL(redirectUri);
  u.searchParams.set('error', error);
  u.searchParams.set('error_description', description);
  if (state) u.searchParams.set('state', state);
  return u.href;
}
