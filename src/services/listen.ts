// -- ClaudeCode: Listen MCP tools. Wraps the Listen service REST API — the
// "what wakes the system up" surface: register sources + consumers (declarative
// handlers), connect gmail, pull namespaced tags, replay. Spec §15. Kept small —
// it's the contract, not a workflow engine.
import type { ToolDef, ToolHandler } from '../types.js';
import { call, okText } from '../client.js';

// -- ClaudeCode 2026-12-10 (mask source tokens): a Listen webhook token is the whole capability (anyone who
// holds it can post to /v1/hooks/<token>; for inbound_email it is the mail address). It must never land in
// a model transcript. Every Listen tool that can return a source runs its answer through maskSourceTokens,
// defensively, even if an older Listen still sends the full value: webhookToken / webhook_token become
// has_token + webhook_token_masked (a fixed mask + the last 4), and the token inside inbound_url /
// inbound_address is masked the same way. Any other string holding a /v1/hooks/<token> path is masked too.
export const TOKEN_MASK = '****';
export const SOURCE_TOKEN_NOTE =
  'The webhook token (and the inbound URL or address built from it) is kept out of this transcript on purpose. ' +
  'The full URL is shown in Admin\'s Listen page when the source is created and when its token is rotated.'; // -- ClaudeCode 2026-12-10 (PR 69 review): no pointer to a route that is not live
const maskTok = (t: string): string => `${TOKEN_MASK}${t.slice(-4)}`;
const HOOK_PATH = /(\/v1\/hooks\/)([^/?#\s"]+)/g;
const TOKEN_KEYS = new Set(['webhookToken', 'webhook_token']);

function maskString(key: string, v: string): string {
  if (key === 'inbound_address' || key === 'inboundAddress') {
    const at = v.lastIndexOf('@');
    return at > 0 ? `${maskTok(v.slice(0, at))}${v.slice(at)}` : maskTok(v);
  }
  return v.replace(HOOK_PATH, (_m, pre: string, tok: string) => `${pre}${tok.startsWith(TOKEN_MASK) ? tok : maskTok(tok)}`);
}

export function maskSourceTokens(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) return value.map((v) => maskSourceTokens(v));
  if (typeof value === 'string') return maskString(key, value);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  let sawToken = false;
  let tokenValue: unknown = null;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (TOKEN_KEYS.has(k)) { sawToken = true; if (typeof v === 'string' && v) tokenValue = v; continue; }
    out[k] = maskSourceTokens(v, k);
  }
  if (sawToken) {
    if (!('has_token' in out)) out.has_token = typeof tokenValue === 'string';
    if (!('webhook_token_masked' in out)) out.webhook_token_masked = typeof tokenValue === 'string' ? maskTok(tokenValue) : null;
  }
  return out;
}

export const tools: ToolDef[] = [
  {
    name: 'lsp_listen_list_sources',
    description:
      "List the tenant's Listen sources (inbound triggers) — gmail polls, catch-hook webhooks, http polls. Shows transport, provider, status, cursor, last-polled. Use for 'what is Listen watching', 'what sources are connected'.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'lsp_listen_register_source',
    description:
      "Register a new inbound source. transport='webhook' (provider 'catch_hook' — mints an inbound_url anything can POST to; provider 'inbound_email' — mints an inbound_address anything can EMAIL, via SendGrid Inbound Parse; the token inside both is shown masked here, never in full) or transport='api_poll' (provider 'gmail' = mailbox poll [then call lsp_listen_connect_source]; 'http'/'rss' = poll a REST endpoint/feed). config carries preset settings (poll url, records_path, id_field, gmail label, etc.).",
    inputSchema: {
      type: 'object',
      properties: {
        transport: { type: 'string', enum: ['webhook', 'api_poll'] },
        provider: { type: 'string', enum: ['catch_hook', 'inbound_email', 'gmail', 'http', 'rss'] },
        account_ref: { type: 'string', description: 'Which account/endpoint (e.g. mailbox email, a label).' },
        config: { type: 'object', description: 'Preset settings (url, records_path, id_field, timestamp_field, since_param, label, max_results).', additionalProperties: true },
        poll_interval_sec: { type: 'number', description: 'For api_poll: how often the scheduler polls.' },
        keys_credential_label: { type: 'string', description: 'For http with auth: the Keys label holding the api_key bundle.' },
        cursor_overlap_sec: { type: 'number', description: 'Date-range lookback overlap so boundary records are never missed (dedup absorbs it).' },
      },
      required: ['transport', 'provider'],
    },
  },
  {
    name: 'lsp_listen_connect_source',
    description:
      "Get the Google consent URL to connect a gmail source's mailbox (one-click 'Connect Gmail'). Returns { auth_url } the user opens. Call after registering a gmail source. Tokens land in Keys; the scheduler then polls the mailbox.",
    inputSchema: {
      type: 'object',
      properties: { source_id: { type: 'string', description: 'The gmail source id from lsp_listen_register_source.' } },
      required: ['source_id'],
    },
  },
  {
    name: 'lsp_listen_register_consumer',
    description:
      "Register a consumer that listens to a source with a declarative handler (a rule list, never code). consumer_key (<kind>:<owner>:<purpose>, e.g. 'assistant:agent_7f3a:family') is the unit of subscription AND the tag namespace prefix. handler = { rules:[{ when:<all/any/not tree of field_*/in_list/always or email shorthands>, then:{ effect:'tag'|'skip'|'reject', tag?, reason?, stop? } }] }. Cheap rules first.",
    inputSchema: {
      type: 'object',
      properties: {
        consumer_key: { type: 'string', description: '<kind>:<owner>:<purpose> — unique per tenant, becomes the tag namespace (IMMUTABLE identity).' },
        label: { type: 'string', description: 'Human display name for the workflow — freely renamable later via PATCH (the consumer_key never changes).' },
        kind: { type: 'string', enum: ['assistant', 'module', 'operator', 'agent'] },
        owner_ref: { type: 'string', description: 'agent/session/user/module id that owns this registration.' },
        source_id: { type: 'string' },
        handler: { type: 'object', description: 'Declarative rule list (see description).', additionalProperties: true },
        tag_retention_days: { type: 'number' },
        backfill_from: { type: 'string', description: 'Back-check window start (ISO, any precision — use this for hours/minutes, e.g. just-sent test mail). Scans the source from here against this new handler now.' },
        backfill_days: { type: 'number', description: 'Back-check convenience: scan the last N days (omit/0 = forward-only). Prefer backfill_from for sub-day windows. Response includes { from, fetched, scanned, tagged }.' },
      },
      required: ['consumer_key', 'source_id', 'handler'],
    },
  },
  {
    name: 'lsp_listen_list_tags',
    description:
      "Pull a consumer's namespaced tags since a watermark (the contract between Listen and consumers). Each tag carries a reason + a record pointer the consumer uses to fetch the body live. Use to see 'what did Listen surface for me'. Poll with `since` = the last tag's created_at.",
    inputSchema: {
      type: 'object',
      properties: {
        consumer_key: { type: 'string' },
        since: { type: 'string', description: 'ISO watermark — only tags created after this.' },
        tag: { type: 'string', description: "Optional tag filter; supports '*' glob (e.g. '*.scanlist.*')." },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'lsp_listen_replay',
    description:
      "Replay a source from a point in time — re-fetch + re-evaluate handlers (e.g. after fixing a handler bug). Dedup absorbs overlap, so no duplicates downstream. Use for 'reprocess last Tuesday', 'backfill since X'.",
    inputSchema: {
      type: 'object',
      properties: {
        source_id: { type: 'string' },
        from: { type: 'string', description: 'ISO point to replay from.' },
      },
      required: ['source_id'],
    },
  },
];

export const handlers: Record<string, ToolHandler> = {
  // -- ClaudeCode 2026-12-10 (mask source tokens): both tools that return a source are masked in the tool.
  lsp_listen_list_sources: async () => okText(maskSourceTokens(await call('listen', '/v1/sources', 'GET'))),
  lsp_listen_register_source: async (args) => {
    const made = maskSourceTokens(await call('listen', '/v1/sources', 'POST', args));
    const masked = made && typeof made === 'object' && !Array.isArray(made) && (made as Record<string, unknown>).has_token === true;
    return okText(masked ? { ...(made as Record<string, unknown>), note: SOURCE_TOKEN_NOTE } : made);
  },
  lsp_listen_connect_source: async (args) => {
    const { source_id } = args as { source_id: string };
    return okText(await call('listen', `/v1/oauth/gmail/start?source_id=${encodeURIComponent(source_id)}`, 'GET'));
  },
  lsp_listen_register_consumer: async (args) => okText(await call('listen', '/v1/consumers', 'POST', args)),
  lsp_listen_list_tags: async (args) => {
    const qs = new URLSearchParams(args as Record<string, string>).toString();
    return okText(await call('listen', `/v1/tags${qs ? `?${qs}` : ''}`, 'GET'));
  },
  lsp_listen_replay: async (args) => {
    const { source_id, ...body } = args as { source_id: string } & Record<string, unknown>;
    return okText(await call('listen', `/v1/sources/${source_id}/replay`, 'POST', body));
  },
};
