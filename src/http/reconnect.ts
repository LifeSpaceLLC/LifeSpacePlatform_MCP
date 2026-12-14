// ClaudeCode 2026-12-14
// -- ClaudeCode: RECONNECT — a revoked or expired registration turned back on with
// one Google sign-in. No AI, no Admin screen, no file edits.
//
// Greg, 2026-12-14: "you are making me babysit 2 AIs to let me oauth. No other app
// does this." Before this, a dead registration meant an admin holding a raw Trust
// JWT had to issue a NEW registration, and the folder's .mcp.json had to be
// rewritten to its new id.
//
// The flow, end to end (oauth-provider.ts wires it):
//   1. /authorize/r/<id> (or the /start/r/<id> page) for a revoked/expired
//      registration renders renderReconnectPage(): one sentence, one button. It
//      names no tenant, no person and no label.
//   2. The button POSTs /oauth/reconnect with a per-transaction state value that
//      must match the one held server-side under the HttpOnly connect_txn cookie.
//   3. The browser goes through the SAME Trust Google sign-in every registration
//      sign-in uses, and returns on the same /oauth/trust/callback.
//   4. attemptReconnect() below decides. Allowed ONLY when BOTH:
//        (a) the signed-in address equals the registration's intended_email
//            (case-insensitive), and
//        (b) that address holds an admin role (ADMIN_ROLES) on the registration's
//            tenant or an ancestor of it — the people who could already issue a
//            new registration for it, so this adds no privilege;
//      and the registration was not revoked with block_reconnect.
//   5. Allowed → the SAME registration id is revived, and the browser is sent
//      back to the normal registered sign-in page, which names where the sign-in
//      code goes; the person confirms with Continue as usual (review item 1: a
//      revive never issues a code by itself).
//      Refused → renderReconnectRefused(), one fixed page whatever the reason.
//   6. Every attempt, either way, leaves one connect_registration_reconnect line.
import { SHELL, esc } from './ui.js';
import { holdsAdminOn, holdsSeat, seatRowsFor, type SeatRow } from './memberships.js';
import { getAncestorIds } from './tenants.js';
import { clipForLog } from './token-gate.js';
import { getReconnectRecord, reviveRegistration, type ReconnectRecord } from './registrations.js';

// ---------------------------------------------------------------------------
// Data seam — Postgres in production; tests pass a stub (same pattern as
// setTxnStore / setSeatRowLoader).
export interface ReconnectStore {
  load(registrationId: string): Promise<ReconnectRecord | undefined>;
  seatRows(email: string): Promise<SeatRow[]>;
  ancestors(tenantId: string): Promise<Set<string>>;
  revive(registrationId: string): Promise<boolean>;
}

const dbStore: ReconnectStore = {
  load: getReconnectRecord,
  seatRows: seatRowsFor,
  ancestors: getAncestorIds,
  revive: reviveRegistration,
};

let store: ReconnectStore = dbStore;
export function setReconnectStore(s: ReconnectStore | null): void {
  store = s ?? dbStore;
}
export function reconnectStore(): ReconnectStore {
  return store;
}

// ---------------------------------------------------------------------------
// Audit. Connect's existing record mechanism is one structured JSON line on
// stdout (connect_registration_full_read, connect_token_accepted, atlas_chat_call),
// which is what Monitor reads from the service log. Reconnect uses the same one.
// Never a token, never the state value, never the cookie.
export type ReconnectResult = 'revived' | 'already_active' | 'refused' | 'error';

export function recordReconnect(fields: {
  registrationId: string | null | undefined;
  email: string | null | undefined;
  result: ReconnectResult;
  reason: string;
  clientAddr: string | null | undefined;
  ua?: string | null;
  via: 'authorize' | 'start';
}): void {
  console.log(JSON.stringify({
    event: 'connect_registration_reconnect',
    registration_id: clipForLog(fields.registrationId ?? null, 64),
    email: clipForLog(fields.email ? fields.email.trim().toLowerCase() : null, 254),
    result: fields.result,
    reason: clipForLog(fields.reason, 40),
    client_addr: clipForLog(fields.clientAddr ?? null, 64),
    ua: clipForLog(fields.ua ?? null, 160), // ClaudeCode 2026-12-14 (review item 7)
    via: fields.via,
  }));
}

// ---------------------------------------------------------------------------
// The decision.
export interface ReconnectOutcome {
  /** revived / already_active = go on with the sign-in; refused / error = the fixed refusal page. */
  result: ReconnectResult;
  /** For the log only. Never rendered. */
  reason: string;
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? '').trim().toLowerCase();
  const y = (b ?? '').trim().toLowerCase();
  return x.length > 0 && x === y;
}

function isLive(r: ReconnectRecord): boolean {
  if (r.revokedAt) return false;
  if (r.expiresAt && new Date(r.expiresAt).getTime() <= Date.now()) return false;
  return true;
}

export async function attemptReconnect(
  registrationId: string,
  email: string,
  ctx: { clientAddr: string | null | undefined; ua?: string | null; via: 'authorize' | 'start' },
): Promise<ReconnectOutcome> {
  const s = store;
  const done = (result: ReconnectResult, reason: string): ReconnectOutcome => {
    recordReconnect({ registrationId, email, result, reason, clientAddr: ctx.clientAddr, ua: ctx.ua, via: ctx.via });
    return { result, reason };
  };
  try {
    const reg = await s.load(registrationId);
    if (!reg) return done('refused', 'unknown_registration');
    if (reg.blockReconnect) return done('refused', 'blocked');
    if (!sameAddress(email, reg.intendedEmail)) return done('refused', 'not_intended_email');
    const [rows, ancestors] = await Promise.all([s.seatRows(email), s.ancestors(reg.tenantId)]);
    if (!holdsAdminOn(rows, email, reg.tenantId, ancestors)) return done('refused', 'not_admin');
    // ClaudeCode 2026-12-14 (review item 4) — the sign-in that follows refuses
    // anyone without a SEAT (memberships.holdsSeat). Check it BEFORE reviving, so a
    // revive never leaves the registration active with a person who cannot use it.
    if (!holdsSeat(rows, email, reg.tenantId, ancestors)) return done('refused', 'no_seat');
    if (isLive(reg)) return done('already_active', 'already_active');
    if (!(await s.revive(registrationId))) return done('refused', 'revive_not_applied');
    return done('revived', reg.revokedAt ? 'was_revoked' : 'was_expired');
  } catch (err) {
    // A failed lookup refuses (fail closed) with the SAME page; only the log differs.
    return done('error', err instanceof Error ? clipForLog(err.message, 40) ?? 'lookup_failed' : 'lookup_failed');
  }
}

// ---------------------------------------------------------------------------
// Pages. Nothing on any of them comes from the registration record beyond the
// status word, which the public summary already serves: no tenant name, no
// labels, no address, no id.

/** The page a revoked or expired registration's sign-in shows. */
export function renderReconnectPage(o: {
  status: 'revoked' | 'expired';
  action: string;      // POST target — /oauth/reconnect
  state: string;       // per-transaction CSRF value, checked against the server-held copy
  copyUrl?: string;    // the same sign-in link, for the "wrong browser" escape
  /** ClaudeCode 2026-12-14 (review item 1) — where the sign-in code will go
   *  (describeOrigin of the client's redirect address). Absent on the start page,
   *  which has no client. */
  destination?: string;
}): string {
  const headline = o.status === 'expired' ? 'This connection has expired' : 'This connection was turned off';
  return SHELL('LifeSpace Connect', `
    <h1>${esc(headline)}</h1>
    <p class="sub">If it is yours, sign in with Google to turn it back on.</p>
    ${o.destination ? `<p class="line">After sign-in, the connection goes to <b>${esc(o.destination)}</b>. If you did not start this, close this tab.</p>` : ''}
    <form method="POST" action="${esc(o.action)}">
      <input type="hidden" name="reconnect_state" value="${esc(o.state)}">
      <button class="btn" type="submit">Reconnect</button>
    </form>
    ${o.copyUrl ? `<p class="footer-line"><a href="#" id="copybtn" class="copy">Wrong browser? Copy this link and open it there.</a></p>
    <input id="authurl" class="offscreen" type="text" readonly value="${esc(o.copyUrl)}">
    <script>
      document.getElementById('copybtn').addEventListener('click', function (e) {
        e.preventDefault();
        var box = document.getElementById('authurl');
        var btn = document.getElementById('copybtn');
        var done = function () { btn.textContent = 'Link copied — open it in the right browser.'; };
        if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(box.value).then(done, function(){ box.select(); document.execCommand('copy'); done(); }); }
        else { box.select(); box.setSelectionRange(0, 99999); document.execCommand('copy'); done(); }
      });
    </script>` : ''}`);
}

/** THE refusal. One fixed page for every reason — wrong account, not an admin,
 *  hard-revoked, unknown id, a failed lookup — so it says nothing about which. */
export const RECONNECT_REFUSED_STATUS = 403;
export function renderReconnectRefused(): string {
  return SHELL('Cannot reconnect', `
    <h1>This connection cannot be reconnected</h1>
    <p class="sub">Nothing was connected. Ask an administrator for a new connection link.</p>`);
}

/** After a revive that had no waiting MCP client (the /start/r/<id> page). */
export function renderReconnected(): string {
  return SHELL('Reconnected', `
    <h1>Reconnected</h1>
    <p class="sub">Reconnected — go back to Claude and start a new session.</p>`);
}
