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
// Strings over STRING_GUARD_BYTES get only the hooks-path check (one pass, no backtracking).
export const TOKEN_MASK = '****';
export const STRING_GUARD_BYTES = 8 * 1024;
export const LISTEN_INBOUND_DOMAIN = 'inbound.lifespace.com';

// Both patterns are linear: a fixed literal, then exactly 48 hex characters, then a one-character lookahead.
const HOOK_TOKEN_RE = /\/v1\/hooks\/([0-9a-f]{48})(?![0-9a-zA-Z])/g;
const INBOUND_ADDR_RE = /(?<![0-9A-Za-z._%+-])([0-9a-f]{48})@inbound\.lifespace\.com(?!\.?[0-9A-Za-z-])/gi; // a trailing full stop is fine, a longer domain is not
// What a masked value looks like, for the write refusal.
export const MASKED_HOOK_RE = /\/v1\/hooks\/\*{4}/;
export const MASKED_INBOUND_RE = /\*{4}[0-9a-f]{0,4}@inbound\.lifespace\.com/i;

export function maskTok(t: string): string {
  return t.length < 12 ? TOKEN_MASK : `${TOKEN_MASK}${t.slice(-4)}`;
}

/** The two exact Listen shapes inside one string. Over the guard size: the hooks path only. */
export function maskShapes(s: string): string {
  if (s.length > STRING_GUARD_BYTES) return s.includes('/v1/hooks/') ? s.replace(HOOK_TOKEN_RE, (_m, t: string) => `/v1/hooks/${maskTok(t)}`) : s;
  let out = s.includes('/v1/hooks/') ? s.replace(HOOK_TOKEN_RE, (_m, t: string) => `/v1/hooks/${maskTok(t)}`) : s;
  if (out.includes('@')) out = out.replace(INBOUND_ADDR_RE, (_m, t: string) => `${maskTok(t)}@${LISTEN_INBOUND_DOMAIN}`);
  return out;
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

/** True when a value (e.g. a flow graph about to be saved) holds a masked hooks URL or inbound address. */
export function holdsMaskedValue(value: unknown): boolean {
  let text: string;
  try { text = JSON.stringify(value) ?? ''; } catch { return false; }
  return MASKED_HOOK_RE.test(text) || MASKED_INBOUND_RE.test(text);
}
