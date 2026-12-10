// -- ClaudeCode 2026-12-10 (mask source tokens, round 3): OFFLINE tests of the Listen tools. They never put a full
// webhook token into the transcript, even when Listen (an older one) still sends it. Global fetch is replaced by
// a recorder; no network. Every token below is a made-up value invented in this file, shaped like Listen's real
// ones (48 lowercase hex); the bearer is a fixed placeholder (not a credential), as in monitor.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

delete process.env.LSP_TOKEN;

let reply: { status: number; body: unknown } = { status: 200, body: {} };
const calls: Array<{ method: string; path: string; body?: string }> = [];
globalThis.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
  calls.push({ method: init?.method ?? 'GET', path: new URL(String(url)).pathname, body: init?.body });
  return new Response(JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { handlers, SOURCE_TOKEN_NOTE } = await import('./listen.js');
const { requestContext } = await import('../request-context.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const hex48 = () => randomBytes(24).toString('hex'); // made-up, same shape as a Listen token
const MADE_UP = hex48();
const MADE_UP_2 = hex48();
const run = (name: string, args: unknown = {}) => requestContext.run({ bearer: PLACEHOLDER }, () => handlers[name](args));
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

const oldRow = (tok: string, extra: Record<string, unknown> = {}) => ({
  id: 'src-1', provider: 'catch_hook', transport: 'webhook', status: 'active', webhookToken: tok,
  inbound_url: `https://listen.lifespace.com/v1/hooks/${tok}`, ...extra,
});

test('list_sources: a full token from an older Listen never reaches the transcript; has_token true and false', async () => {
  reply = { status: 200, body: [oldRow(MADE_UP), { id: 'src-2', provider: 'rss', transport: 'api_poll', webhookToken: null }] };
  const out = text(await run('lsp_listen_list_sources'));
  assert.ok(!out.includes(MADE_UP), 'no full token anywhere in the tool result');
  const rows = JSON.parse(out) as Array<Record<string, unknown>>;
  assert.equal(rows[0].has_token, true);
  assert.equal(rows[0].webhook_token_masked, `****${MADE_UP.slice(-4)}`);
  assert.equal(rows[0].inbound_url, `https://listen.lifespace.com/v1/hooks/****${MADE_UP.slice(-4)}`);
  assert.ok(!('webhookToken' in rows[0]));
  assert.equal(rows[1].has_token, false);
  assert.equal(rows[1].webhook_token_masked, null);
});

test('list_sources: a masked Listen answer is kept to the mask + last 4 (an upstream mask is never trusted)', async () => {
  reply = { status: 200, body: [{ id: 'src-1', has_token: true, webhook_token_masked: `****${MADE_UP.slice(-4)}` }, { id: 'src-9', has_token: true, webhook_token_masked: `****${MADE_UP}` }] };
  const rows = JSON.parse(text(await run('lsp_listen_list_sources'))) as Array<Record<string, unknown>>;
  assert.equal(rows[0].webhook_token_masked, `****${MADE_UP.slice(-4)}`);
  assert.equal(rows[1].webhook_token_masked, `****${MADE_UP.slice(-4)}`, 'a long upstream "mask" is cut to the last 4');
});

test('register_source: the token minted at creation is masked, the note says "at create" only', async () => {
  reply = { status: 201, body: oldRow(MADE_UP_2, { provider: 'inbound_email', inbound_address: `${MADE_UP_2}@inbound.lifespace.com`, webhookSecretLabel: 'zz-made-up-label' }) };
  const out = text(await run('lsp_listen_register_source', { transport: 'webhook', provider: 'inbound_email', webhook_secret_label: 'zz-made-up-label' }));
  assert.ok(!out.includes(MADE_UP_2), 'no full token anywhere in the tool result');
  const b = JSON.parse(out) as Record<string, unknown>;
  assert.equal(b.inbound_address, `****${MADE_UP_2.slice(-4)}@inbound.lifespace.com`);
  assert.equal(b.has_token, true);
  assert.equal(b.note, SOURCE_TOKEN_NOTE);
  assert.match(String(b.note), /when the source is created/);
  assert.ok(!/rotat/i.test(String(b.note)) && !String(b.note).includes('reveal-token'));
});

test('register_source: webhook_secret_label is passed to Listen and never echoed back', async () => {
  reply = { status: 201, body: oldRow(MADE_UP, { provider: 'inbound_email', webhookSecretLabel: 'zz-made-up-label' }) };
  const out = text(await run('lsp_listen_register_source', { transport: 'webhook', provider: 'inbound_email', webhook_secret_label: 'zz-made-up-label' }));
  assert.equal(JSON.parse(calls.at(-1)!.body!).webhook_secret_label, 'zz-made-up-label', 'sent to Listen');
  assert.ok(!out.includes('zz-made-up-label'), 'not echoed back');
});

test('register_source: a poll source (no token) gets no note', async () => {
  reply = { status: 201, body: { id: 'src-3', provider: 'rss', transport: 'api_poll', webhookToken: null } };
  const b = JSON.parse(text(await run('lsp_listen_register_source', { transport: 'api_poll', provider: 'rss' }))) as Record<string, unknown>;
  assert.equal(b.has_token, false);
  assert.equal(b.note, undefined);
});

test('register_consumer: a token inside the answer is masked', async () => {
  reply = { status: 201, body: { id: 'c1', consumerKey: 'module:x:y', sourceId: 'src-1', label: `posts to https://listen.lifespace.com/v1/hooks/${MADE_UP}`, source: { webhookToken: MADE_UP } } };
  const out = text(await run('lsp_listen_register_consumer', { consumer_key: 'module:x:y', source_id: 'src-1', handler: { rules: [] } }));
  assert.ok(!out.includes(MADE_UP), out);
});
