// -- ClaudeCode 2026-11-28 (security, order H1): RECORD first, REFUSE second.
//
// Connect accepts any Trust-signed JWT on /mcp (oauth-provider.ts verifyAccessToken) and on the
// registrations API (registrations-api.ts authenticate): refresh tokens (typ 'refresh', 30 days,
// role frozen at issue) and other apps' tokens included. Before refusing anything we record, for
// every ACCEPTED token, the facts needed to know what would break: app id, audience, typ, role,
// the caller's user-agent and address (req.ip with trust proxy on: the LEFT-most forwarded entry). Never the
// token, never the email.
//
// The refusal is behind CONNECT_TOKEN_STRICT, OFF by default. With it 'on':
//   - typ 'refresh' is refused;
//   - an `aud` that is present must name only accepted apps (Platform, Connect).
// A token with no `aud` (agent tokens) is not refused by the audience rule.
import type { Request } from 'express';

/** The LifeSpace Platform Trust app (Admin, Execute, phone, stdio MCP). */
export const PLATFORM_APP_ID = 'f0fdabce-2f34-4671-971e-50041f2297c8';

export function acceptedAudiences(): Set<string> {
  const s = new Set<string>([PLATFORM_APP_ID]);
  const connect = process.env.CONNECT_TRUST_APP_ID;
  if (connect) s.add(connect.trim().toLowerCase());
  return s;
}

export function strictTokens(): boolean {
  return (process.env.CONNECT_TOKEN_STRICT ?? '').trim().toLowerCase() === 'on';
}

/** -- ClaudeCode 2026-11-28 (H1 review): the caller's address is req.ip with trust proxy TRUE (server-http.ts)
 *  — the LEFT-most forwarded entry, the only one a live test proved Railway's edge controls. */
export function clientAddress(req: Pick<Request, 'ip' | 'socket'>): string {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

function audList(claims: Record<string, unknown>): string[] | null {
  const a = claims.aud;
  if (typeof a === 'string') return [a.toLowerCase()];
  if (Array.isArray(a)) return a.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
  return null;
}

// Control characters, plus U+2028/U+2029 (line and paragraph separators), are removed.
const clip = (v: unknown, n = 120): string | null => (typeof v === 'string' && v.length > 0 ? v.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, '').slice(0, n) : null);

/** The facts recorded for a token. No token, no email, no user id, no tenant id. */
export function tokenFacts(claims: Record<string, unknown>): Record<string, unknown> {
  const aud = audList(claims);
  return {
    app_id: clip(claims.app_id, 64),
    aud: aud ? aud.slice(0, 4) : null,
    typ: clip(claims.typ, 20),
    purpose: clip(claims.purpose, 40),
    role: clip(claims.role, 30),
  };
}

/** Why strict mode would refuse this token, or null. Always computed (so the log can say it). */
export function wouldRefuse(claims: Record<string, unknown>): string | null {
  if (claims.typ === 'refresh') return 'refresh_token';
  if (Object.prototype.hasOwnProperty.call(claims, 'purpose')) return 'purpose_token'; // -- H1 review: its own rule
  const ok = acceptedAudiences();
  const aud = audList(claims);
  if (aud) {
    if (aud.length === 0 || aud.some((a) => !ok.has(a))) return 'audience';
  } else {
    // -- H1 review: no audience → the token's own app must be an accepted one.
    const app = typeof claims.app_id === 'string' ? claims.app_id.toLowerCase() : '';
    if (!ok.has(app)) return 'app_id';
  }
  return null;
}

/** Refuse only when the switch is on. */
export function refusalReason(claims: Record<string, unknown>): string | null {
  return strictTokens() ? wouldRefuse(claims) : null;
}

// -- ClaudeCode 2026-11-28 (H1 review): FOLDED log. The first line of each token kind (where + facts +
// would_refuse + outcome) per 10 minutes, carrying how many were seen since the last line of that kind.
export const TOKEN_LOG_FOLD_MS = 10 * 60 * 1000;
// -- ClaudeCode 2026-11-28 (H1 review follow-up): each kind keeps the fields of its last line, so a 10-minute
// timer (unref'd) can write any count still pending — before, a kind's running count was written only when
// the NEXT token of that kind arrived after the window, so a burst then silence was never recorded.
const folded = new Map<string, { last: number; since: number; base: Record<string, unknown> }>();
let tokenLogClock: () => number = () => Date.now();
let tokenLogTimer: ReturnType<typeof setInterval> | null = null;
/** Tests only. */
export function __resetTokenLogForTests(): void { folded.clear(); }
/** Tests only: a fixed clock (null = the real one). */
export function __setTokenLogClockForTests(c: (() => number) | null): void { tokenLogClock = c ?? (() => Date.now()); }
/** Tests only: run the timer's work now. */
export function __flushTokenLogForTests(): void { flushPendingCounts(); }
/** The log cleaner shared with registrations-api.ts: control characters (and U+2028/U+2029) removed, cut. */
export const clipForLog = clip;

function flushPendingCounts(): void {
  const now = tokenLogClock();
  for (const [key, hit] of folded) {
    if (hit.since > 0 && now - hit.last >= TOKEN_LOG_FOLD_MS) {
      console.log(JSON.stringify({ ...hit.base, count: hit.since }));
      folded.set(key, { ...hit, last: now, since: 0 });
    }
  }
}

function foldedLine(event: string, where: string, claims: Record<string, unknown>, req: Pick<Request, 'headers' | 'ip' | 'socket'>, extra: Record<string, unknown>): void {
  const facts = tokenFacts(claims);
  const key = JSON.stringify([event, where, facts, extra]);
  const now = tokenLogClock();
  const base = {
    event, where, ...facts, ...extra,
    ua: clip(req.headers['user-agent'], 160),
    client_addr: clip(clientAddress(req), 64),
  };
  if (!tokenLogTimer) { tokenLogTimer = setInterval(flushPendingCounts, TOKEN_LOG_FOLD_MS); tokenLogTimer.unref?.(); }
  const hit = folded.get(key) ?? { last: 0, since: 0, base };
  hit.since += 1;
  hit.base = base;
  if (now - hit.last < TOKEN_LOG_FOLD_MS) { folded.set(key, hit); return; }
  if (folded.size > 2000) folded.clear();
  console.log(JSON.stringify({ ...base, count: hit.since }));
  folded.set(key, { last: now, since: 0, base });
}

/** Record the token and decide: returns the refusal reason (strict mode only) or null. A refused token
 *  is logged as connect_token_refused, never as accepted. */
export function gateToken(where: 'mcp' | 'registrations_api', claims: Record<string, unknown>, req: Pick<Request, 'headers' | 'ip' | 'socket'>): string | null {
  const would = wouldRefuse(claims);
  const why = strictTokens() ? would : null;
  if (why) foldedLine('connect_token_refused', where, claims, req, { reason: why });
  else foldedLine('connect_token_accepted', where, claims, req, { would_refuse: would });
  return why;
}
