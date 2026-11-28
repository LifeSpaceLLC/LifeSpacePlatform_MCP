// -- ClaudeCode 2026-11-28 (security, order H1): RECORD first, REFUSE second.
//
// Connect accepts any Trust-signed JWT on /mcp (oauth-provider.ts verifyAccessToken) and on the
// registrations API (registrations-api.ts authenticate): refresh tokens (typ 'refresh', 30 days,
// role frozen at issue) and other apps' tokens included. Before refusing anything we record, for
// every ACCEPTED token, the facts needed to know what would break: app id, audience, typ, role,
// the caller's user-agent and right-most forwarded address. Never the token, never the email.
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

/** Right-most X-Forwarded-For entry (what the edge saw), else the socket address. */
export function clientAddress(req: Pick<Request, 'headers' | 'socket'>): string {
  const raw = req.headers['x-forwarded-for'];
  const joined = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof joined === 'string') {
    const parts = joined.split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function audList(claims: Record<string, unknown>): string[] | null {
  const a = claims.aud;
  if (typeof a === 'string') return [a.toLowerCase()];
  if (Array.isArray(a)) return a.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase());
  return null;
}

const clip = (v: unknown, n = 120): string | null => (typeof v === 'string' && v.length > 0 ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, n) : null);

/** The facts recorded for an accepted token. No token, no email, no tenant id. */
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

/** One structured line per accepted token. */
export function recordAcceptedToken(where: 'mcp' | 'registrations_api', claims: Record<string, unknown>, req: Pick<Request, 'headers' | 'socket'>): void {
  console.log(JSON.stringify({
    event: 'connect_token_accepted',
    where,
    ...tokenFacts(claims),
    would_refuse: wouldRefuse(claims), // what CONNECT_TOKEN_STRICT=on would do with this token
    ua: clip(req.headers['user-agent'], 160),
    client_addr: clip(clientAddress(req), 64),
  }));
}

/** Why strict mode would refuse this token, or null. Always computed (so the log can say it). */
export function wouldRefuse(claims: Record<string, unknown>): string | null {
  if (claims.typ === 'refresh') return 'refresh_token';
  const aud = audList(claims);
  if (aud) {
    const ok = acceptedAudiences();
    if (aud.length === 0 || aud.some((a) => !ok.has(a))) return 'audience';
  }
  return null;
}

/** Refuse only when the switch is on. */
export function refusalReason(claims: Record<string, unknown>): string | null {
  return strictTokens() ? wouldRefuse(claims) : null;
}
