// -- ClaudeCode 2026-12-10 (mask source tokens, round 3): mask KNOWN PLACES only, with linear patterns.
// A Listen webhook token is the whole capability (anyone holding it can post to /v1/hooks/<token>; for
// inbound_email it is the mail address), so it must never land in a model transcript. Listen mints it as
// crypto.randomBytes(24).toString('hex') = exactly 48 lowercase hex (Listen src/routes/sources.ts:30, used at
// :75 create and :171 rotate), and shows it in exactly two shapes: …/v1/hooks/<token> and
// <token>@inbound.lifespace.com. Only those two exact shapes are masked inside strings. Ordinary data (query
// strings, templates, JMESPath, other URLs, emails, nested graphs) is returned byte-identical.
//
// Two entry points:
//   maskListenAnswer — Listen tools (small answers, never written back by any MCP tool): token FIELDS on source
//     rows (webhookToken / webhook_token in any case, inbound_token) become has_token + a recomputed
//     webhook_token_masked; an upstream webhook_token_masked is never passed through; inbound_address's local
//     part is masked; plus the two string shapes.
//   maskFlowAnswer — Flow tools: the publish answer's top-level trigger rows (config.webhook_token → has_token +
//     webhook_token_masked) and, everywhere, only the two string shapes. No other field is touched, no depth cut.
// -- ClaudeCode 2026-12-10 (mask follow-up): both shapes are checked on every string, any length (the 8 KB guard is
// gone: a 9 KB non-JSON http body leaked an address). The hooks path is a linear regex; the inbound address is
// found by scanning for the domain with indexOf and checking the 48 characters before it, so a long string costs
// one pass. The inbound domain comes from configuration (LSP_LISTEN_INBOUND_DOMAIN), default today's value.
export const TOKEN_MASK = '****';
export const DEFAULT_INBOUND_DOMAIN = 'inbound.lifespace.com';
// -- ClaudeCode 2026-12-10 (follow-up round 2): ASCII-only, length-preserving lower case. String#toLowerCase can
// LENGTHEN a string (a capital dotted I becomes two characters), so positions found in its result must never be
// used on the original. Only A-Z change here, one character for one.
export const asciiLower = (x: string): string => x.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
/** The inbound domain from a configuration value: trimmed, ASCII lower case; blank or absent = the default. */
export function inboundDomainFrom(raw: string | undefined): string {
  const d = asciiLower((raw ?? '').trim());
  return d || DEFAULT_INBOUND_DOMAIN;
}
export const LISTEN_INBOUND_DOMAIN = inboundDomainFrom(process.env.LSP_LISTEN_INBOUND_DOMAIN);
export const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HOOK_TOKEN_RE = /\/v1\/hooks\/([0-9a-f]{48})(?![0-9a-zA-Z])/g;
// What a masked value looks like, for the write refusal: 3 or more stars, or 3 or more percent-encoded stars
// (%2A), where the token would be. Hand-edited forms count too.
const STARS = '(?:\\*{3,}|(?:%2[aA]){3,})';
export const MASKED_HOOK_RE = new RegExp(`\\/v1\\/hooks\\/${STARS}`, 'i');
export const maskedInboundRe = (domain: string): RegExp => new RegExp(`${STARS}[0-9A-Za-z]{0,8}@${escapeRe(domain)}`, 'i');
export const MASKED_INBOUND_RE = maskedInboundRe(LISTEN_INBOUND_DOMAIN);

const isHex = (c: number) => (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
const isLocalChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
const isDomainChar = (c: number) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45;
/** Every `<48 hex>@<inbound domain>` (exact local part, exact domain end) masked. One pass. */
export function maskInboundAddresses(s: string, domain: string = LISTEN_INBOUND_DOMAIN): string {
  const needle = `@${asciiLower(domain)}`;
  const lower = asciiLower(s); // same length as s: every position below is valid on s
  if (lower.length !== s.length) return s; // cannot happen (A-Z only); never index one string with another's positions
  let from = 0;
  let out = '';
  let last = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    from = at + needle.length;
    const end = at + needle.length;
    // domain must end here: next char is not a domain char, or is a '.' not followed by one
    const n1 = s.charCodeAt(end);
    if (end < s.length && (isDomainChar(n1) || (n1 === 46 && end + 1 < s.length && isDomainChar(s.charCodeAt(end + 1))))) continue;
    const start = at - 48;
    if (start < 0) continue;
    let ok = true;
    for (let i = start; i < at; i++) if (!isHex(s.charCodeAt(i))) { ok = false; break; }
    if (!ok || (start > 0 && isLocalChar(s.charCodeAt(start - 1)))) continue;
    out += s.slice(last, start) + maskTok(s.slice(start, at)); // the domain text stays as written
    last = at;
  }
  return last === 0 ? s : out + s.slice(last);
}

export function maskTok(t: string): string {
  return t.length < 12 ? TOKEN_MASK : `${TOKEN_MASK}${t.slice(-4)}`;
}

/** The two exact Listen shapes inside one string, any length. */
export function maskShapes(s: string): string {
  const out = s.includes('/v1/hooks/') ? s.replace(HOOK_TOKEN_RE, (_m, t: string) => `/v1/hooks/${maskTok(t)}`) : s;
  return out.includes('@') ? maskInboundAddresses(out) : out;
}

// Walk and apply a per-object rule; strings get maskShapes. No depth cut (Flow answers are returned whole).
function walk(value: unknown, onObject: (o: Record<string, unknown>) => Record<string, unknown>): unknown {
  if (typeof value === 'string') return maskShapes(value);
  if (Array.isArray(value)) return value.map((v) => walk(v, onObject));
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walk(v, onObject);
  return onObject(out);
}

// ─── Listen: field-based on source / consumer rows ───────────────────────────
const norm = (k: string): string => k.toLowerCase().replace(/[_-]/g, '');
const TOKEN_KEYS = new Set(['webhooktoken', 'inboundtoken']);
function listenRow(o: Record<string, unknown>): Record<string, unknown> {
  let sawToken = false;
  let tok: string | null = null;
  let upMasked: unknown;
  let upHas: unknown;
  let touched = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    const nk = norm(k);
    if (TOKEN_KEYS.has(nk)) { sawToken = true; touched = true; if (typeof v === 'string' && v) tok = v; continue; }
    if (nk === 'webhooktokenmasked') { upMasked = v; touched = true; continue; }
    if (nk === 'hastoken') { upHas = v; touched = true; continue; }
    // -- ClaudeCode 2026-12-10 (mask follow-up): the secret label is never shown; only whether there is one (a caller
    // who wrongly put a secret VALUE there would otherwise see it echoed).
    if (nk === 'webhooksecretlabel') { out.has_webhook_secret = typeof v === 'string' && v.length > 0; continue; }
    if (nk === 'inboundaddress' && typeof v === 'string') {
      const at = v.lastIndexOf('@');
      const local = at > 0 ? v.slice(0, at) : v;
      out[k] = /^\*{4}[^*]{0,4}$/.test(local) ? v : `${maskTok(local)}${at > 0 ? v.slice(at) : ''}`;
      continue;
    }
    out[k] = v;
  }
  if (!touched) return out;
  if (sawToken) {
    out.has_token = tok !== null;
    out.webhook_token_masked = tok !== null ? maskTok(tok) : null;
  } else {
    // A masked Listen: never pass its webhook_token_masked through; keep at most the mask + last 4.
    const m = typeof upMasked === 'string' ? upMasked.replace(/^\*+/, '') : '';
    out.has_token = upHas === true || m.length > 0;
    out.webhook_token_masked = m ? (m.length <= 4 ? `${TOKEN_MASK}${m}` : maskTok(m)) : (out.has_token ? TOKEN_MASK : null);
  }
  return out;
}
export function maskListenAnswer(value: unknown): unknown {
  return walk(value, listenRow);
}

// ─── Flow: trigger rows only, plus the two string shapes ─────────────────────
function flowTriggerRow(o: Record<string, unknown>): Record<string, unknown> {
  // A Flow trigger row: { kind: 'webhook', config: { source_id, webhook_token, inbound_url, … } }.
  if (o.kind !== 'webhook' || !o.config || typeof o.config !== 'object' || Array.isArray(o.config)) return o;
  const cfg = o.config as Record<string, unknown>;
  if (!('webhook_token' in cfg)) return o;
  const { webhook_token: tok, ...rest } = cfg;
  const t = typeof tok === 'string' && tok ? tok : null;
  return { ...o, config: { ...rest, has_token: t !== null, webhook_token_masked: t ? maskTok(t) : null } };
}
export function maskFlowAnswer(value: unknown): unknown {
  const out = walk(value, (o) => o);
  // Trigger rows appear only in the publish answer's top-level `triggers` list; nowhere else is touched.
  if (out && typeof out === 'object' && !Array.isArray(out) && Array.isArray((out as Record<string, unknown>).triggers)) {
    const o = out as Record<string, unknown>;
    return { ...o, triggers: (o.triggers as unknown[]).map((t) => (t && typeof t === 'object' && !Array.isArray(t) ? flowTriggerRow(t as Record<string, unknown>) : t)) };
  }
  return out;
}

// -- ClaudeCode 2026-12-10 (mask follow-up): run answers (run, run_get, runs_list) also mask the VALUE of three exact
// field names anywhere: webhookToken and webhook_token (a step that reads Listen's sources API puts a bare token
// there) and inbound_url (its /v1/hooks/ segment, whatever its length). Every other field is untouched.
function runFields(o: Record<string, unknown>): Record<string, unknown> {
  if (!('webhookToken' in o) && !('webhook_token' in o) && !('inbound_url' in o)) return o;
  const out: Record<string, unknown> = { ...o };
  // -- ClaudeCode 2026-12-10 (follow-up round 2): only a value shaped like a Listen token (48 hex) is masked; any
  // other value (short, a cursor, already masked) is left untouched.
  for (const k of ['webhookToken', 'webhook_token'] as const) if (typeof out[k] === 'string' && /^[0-9a-fA-F]{48}$/.test(out[k] as string)) out[k] = maskTok(out[k] as string);
  if (typeof out.inbound_url === 'string') out.inbound_url = (out.inbound_url as string).replace(/(\/v1\/hooks\/)([^/?#\s]+)/i, (_m, pre: string, seg: string) => `${pre}${/^\*{4}[^*]{0,4}$/.test(seg) ? seg : maskTok(seg)}`);
  return out;
}
export function maskFlowRunAnswer(value: unknown): unknown {
  return walk(maskFlowAnswer(value), runFields);
}

/** True when a value (e.g. a flow graph about to be saved) holds a masked hooks URL or inbound address. */
export function holdsMaskedValue(value: unknown): boolean {
  let text: string;
  try { text = JSON.stringify(value) ?? ''; } catch { return false; }
  return MASKED_HOOK_RE.test(text) || MASKED_INBOUND_RE.test(text);
}
