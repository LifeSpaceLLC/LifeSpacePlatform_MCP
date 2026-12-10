// -- ClaudeCode 2026-12-10 (mask source tokens, round 2): the ONE masking helper for tool results that can
// carry a Listen webhook token. A webhook token is the whole capability (anyone holding it can post to
// /v1/hooks/<token>; for inbound_email it is the mail address), so it must never land in a model transcript.
// Used by every Listen and Flow tool, and by call() on error replies from those two services.
//
// What it does, walking objects and arrays (items keep their parent key) to a bounded depth:
//   • token keys, matched case-insensitively with or without _ / - (webhookToken, WEBHOOK_TOKEN, inbound_token;
//     and a key named `token` inside a source- or trigger-like object) are REMOVED and replaced by
//     has_token + webhook_token_masked, recomputed here; an upstream webhook_token_masked is never trusted;
//   • any /v1/hooks/<segment> (case-insensitive, also after URL-decoding) has its segment masked; a segment that
//     already starts with **** is masked again when it is longer than the mask form;
//   • in anything URL-shaped: userinfo (user:pass@) and the VALUES of query parameters whose name contains
//     token, key, secret, signature or masked;
//   • an email address whose local part has the shape of a Listen token (32+ hex characters), and the local
//     part of any value under an inbound-address key.
// The mask: '****' + the last 4 characters; a value shorter than 12 characters shows none ('****').
export const TOKEN_MASK = '****';
const MIN_SHOWN_LEN = 12;
const MAX_DEPTH = 40;

export function maskTok(t: string): string {
  const raw = t.replace(/^\*+/, '');
  return raw.length < MIN_SHOWN_LEN ? TOKEN_MASK : `${TOKEN_MASK}${raw.slice(-4)}`;
}
// A segment that is already exactly the mask form (**** or ****xxxx) stays; anything longer is re-masked.
const isMaskForm = (s: string): boolean => s === TOKEN_MASK || /^\*{4}[^*]{4}$/.test(s);
const maskSegment = (s: string): string => (isMaskForm(s) ? s : maskTok(s));

const norm = (k: string): string => k.toLowerCase().replace(/[_\-\s]/g, '');
const TOKEN_KEYS = new Set(['webhooktoken', 'inboundtoken', 'hooktoken']);
const ADDRESS_KEYS = new Set(['inboundaddress']);
// Keys that mark an object as a Listen source or a Flow trigger (so a bare `token` key in it is the token).
const SOURCE_LIKE = new Set(['provider', 'transport', 'sourceid', 'inboundurl', 'inboundaddress', 'consumerkey', 'webhooktoken', 'kind', 'accountref']);

const HOOK_RE = /(\/v1\/hooks\/)([^/?#\s"'<>]+)/gi;
const USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/?#\s@"'<>]+)@/gi;
const SECRET_QUERY_RE = /([?&;][^=&?#;\s"'<>]*?(?:token|key|secret|signature|masked)[^=&?#;\s"'<>]*=)([^&#;\s"'<>]*)/gi;
const TOKEN_EMAIL_RE = /\b([0-9a-f]{32,})@/gi;

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function maskString(key: string, v: string): string {
  // Decode first so an encoded path (%2Fv1%2Fhooks%2F…) is seen; the decoded form is what is returned then.
  const decoded = safeDecode(v);
  let s = /\/v1\/hooks\//i.test(decoded) && !/\/v1\/hooks\//i.test(v) ? decoded : v;
  s = s.replace(HOOK_RE, (_m, pre: string, seg: string) => `${pre}${maskSegment(seg)}`);
  s = s.replace(USERINFO_RE, (_m, scheme: string) => `${scheme}${TOKEN_MASK}@`);
  s = s.replace(SECRET_QUERY_RE, (_m, name: string, val: string) => (val ? `${name}${TOKEN_MASK}` : name));
  s = s.replace(TOKEN_EMAIL_RE, (_m, local: string) => `${maskTok(local)}@`);
  if (ADDRESS_KEYS.has(norm(key))) {
    const at = s.lastIndexOf('@');
    const local = at > 0 ? s.slice(0, at) : s;
    if (!isMaskForm(local)) s = at > 0 ? `${maskTok(local)}${s.slice(at)}` : maskTok(s);
  }
  return s;
}

export function maskTokens(value: unknown, key = '', depth = 0): unknown {
  if (depth > MAX_DEPTH) return '[too deep]';
  if (typeof value === 'string') return maskString(key, value);
  if (Array.isArray(value)) return value.map((v) => maskTokens(v, key, depth + 1)); // items keep the parent key
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const sourceLike = entries.some(([k]) => SOURCE_LIKE.has(norm(k)));
  const out: Record<string, unknown> = {};
  let sawToken = false;
  let tokenValue: string | null = null;
  let upstreamMasked: unknown;
  let upstreamHas: unknown;
  for (const [k, v] of entries) {
    const nk = norm(k);
    if (TOKEN_KEYS.has(nk) || (nk === 'token' && sourceLike)) {
      sawToken = true;
      if (typeof v === 'string' && v) tokenValue = v;
      continue;
    }
    if (nk === 'webhooktokenmasked') { upstreamMasked = v; continue; }
    if (nk === 'hastoken') { upstreamHas = v; continue; }
    out[k] = maskTokens(v, k, depth + 1);
  }
  if (sawToken) {
    out.has_token = tokenValue !== null;
    out.webhook_token_masked = tokenValue !== null ? maskTok(tokenValue) : null;
  } else if (upstreamMasked !== undefined || upstreamHas !== undefined) {
    // A masked upstream (newer Listen): its webhook_token_masked is recomputed, never passed through.
    out.has_token = upstreamHas === true || (typeof upstreamMasked === 'string' && upstreamMasked.length > 0);
    out.webhook_token_masked = typeof upstreamMasked === 'string' && upstreamMasked ? maskSegment(upstreamMasked) : null;
  }
  return out;
}
