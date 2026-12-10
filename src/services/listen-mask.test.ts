// -- ClaudeCode 2026-12-10 (mask source tokens): OFFLINE tests. The Listen tools that return a source never
// put a full webhook token into the transcript, even when Listen (an older one) still sends it. Global fetch
// is replaced by a recorder; no network. Every token below is a made-up string invented in this file, and
// the bearer is a fixed placeholder (not a credential), as in monitor.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.LSP_TOKEN;

let reply: { status: number; body: unknown } = { status: 200, body: {} };
const calls: Array<{ method: string; path: string }> = [];
globalThis.fetch = (async (url: string, init?: { method?: string }) => {
  calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname });
  return new Response(JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { handlers, maskSourceTokens, SOURCE_TOKEN_NOTE } = await import('./listen.js');
const { requestContext } = await import('../request-context.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const MADE_UP = 'zzmadeuptokenabcdef0123456789wxyz'; // made-up webhook token
const MADE_UP_2 = 'zzanothermadeuptoken9876543210qrst'; // made-up webhook token
const run = (name: string, args: unknown = {}) => requestContext.run({ bearer: PLACEHOLDER }, () => handlers[name](args));
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

// What an older Listen sends today: the full token on the row, and (on get/create) a URL and address built from it.
const oldRow = (tok: string, extra: Record<string, unknown> = {}) => ({
  id: 'src-1', provider: 'catch_hook', transport: 'webhook', status: 'active', webhookToken: tok,
  inbound_url: `https://listen.example.com/v1/hooks/${tok}`, ...extra,
});

test('list_sources: a full token from an older Listen never reaches the transcript', async () => {
  reply = { status: 200, body: [oldRow(MADE_UP), { id: 'src-2', provider: 'rss', transport: 'api_poll', webhookToken: null }] };
  const out = text(await run('lsp_listen_list_sources'));
  assert.ok(!out.includes(MADE_UP), 'no full token anywhere in the tool result');
  const rows = JSON.parse(out) as Array<Record<string, unknown>>;
  assert.equal(rows[0].has_token, true);
  assert.equal(rows[0].webhook_token_masked, `****${MADE_UP.slice(-4)}`);
  assert.equal(rows[0].inbound_url, `https://listen.example.com/v1/hooks/****${MADE_UP.slice(-4)}`);
  assert.ok(!('webhookToken' in rows[0]));
  assert.equal(rows[1].has_token, false);
  assert.equal(rows[1].webhook_token_masked, null);
  assert.deepEqual(calls.at(-1), { method: 'GET', path: '/v1/sources' });
});

test('list_sources: an already-masked Listen answer passes through unchanged', async () => {
  const masked = [{ id: 'src-1', has_token: true, webhook_token_masked: `****${MADE_UP.slice(-4)}` }];
  reply = { status: 200, body: masked };
  assert.deepEqual(JSON.parse(text(await run('lsp_listen_list_sources'))), masked);
});

test('register_source: the token minted at creation is masked, with a line saying where to see it', async () => {
  reply = { status: 201, body: oldRow(MADE_UP_2, { provider: 'inbound_email', inbound_address: `${MADE_UP_2}@inbound.example.com` }) };
  const out = text(await run('lsp_listen_register_source', { transport: 'webhook', provider: 'inbound_email' }));
  assert.ok(!out.includes(MADE_UP_2), 'no full token anywhere in the tool result');
  const b = JSON.parse(out) as Record<string, unknown>;
  assert.equal(b.inbound_address, `****${MADE_UP_2.slice(-4)}@inbound.example.com`);
  assert.equal(b.has_token, true);
  assert.equal(b.note, SOURCE_TOKEN_NOTE);
  // -- ClaudeCode 2026-12-10 (PR 69 review): the note points at Admin's Listen page, never at a route that is not live.
  assert.match(String(b.note), /Admin's Listen page/);
  assert.ok(!String(b.note).includes('reveal-token'));
});

test('register_source: a poll source (no token) gets no note', async () => {
  reply = { status: 201, body: { id: 'src-3', provider: 'rss', transport: 'api_poll', webhookToken: null } };
  const b = JSON.parse(text(await run('lsp_listen_register_source', { transport: 'api_poll', provider: 'rss' }))) as Record<string, unknown>;
  assert.equal(b.has_token, false);
  assert.equal(b.note, undefined);
});

test('maskSourceTokens: snake_case token keys, nested rows and stray hook URLs are masked too', () => {
  const out = JSON.stringify(maskSourceTokens({ sources: [{ webhook_token: MADE_UP }], hint: `post to /v1/hooks/${MADE_UP_2}?x=1` }));
  assert.ok(!out.includes(MADE_UP) && !out.includes(MADE_UP_2));
  assert.ok(out.includes(`/v1/hooks/****${MADE_UP_2.slice(-4)}?x=1`));
});
