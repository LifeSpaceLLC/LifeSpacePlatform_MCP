// -- ClaudeCode 2026-12-10 (mask source tokens, round 2): OFFLINE tests of the shared masking helper, the Flow
// tools, list_tags' argument filter and call()'s error replies. Global fetch is a recorder; no network. Every
// token, URL and address below is a made-up value invented in this file; the bearer is a placeholder.
import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.LSP_TOKEN;

let reply: { status: number; body: unknown; raw?: string } = { status: 200, body: {} };
const calls: Array<{ method: string; url: URL }> = [];
globalThis.fetch = (async (url: string, init?: { method?: string }) => {
  calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)) });
  return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { maskTokens, maskTok } = await import('./mask-tokens.js');
const { handlers: flow } = await import('./services/flow.js');
const { handlers: listen } = await import('./services/listen.js');
const { requestContext } = await import('./request-context.js');
const { NON_JSON_ERROR } = await import('./client.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const TOK = 'zzmadeuptoken0123456789abcdefWXYZ';            // made-up, 33 chars
const HEX = 'abcdef0123456789abcdef0123456789abcdef0123456789'; // made-up, Listen-token shaped (48 hex)
const run = (h: Record<string, (a: unknown) => Promise<unknown>>, name: string, args: unknown = {}) =>
  requestContext.run({ bearer: PLACEHOLDER }, () => h[name](args)) as Promise<{ content: Array<{ text: string }> }>;
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;
const s = (v: unknown) => JSON.stringify(v);

// ─── helper branches ─────────────────────────────────────────────────────────
test('key names: any case, with or without _ or -, plus inbound_token', () => {
  for (const k of ['webhookToken', 'webhook_token', 'WEBHOOK_TOKEN', 'WebhookToken', 'webhooktoken', 'webhook-token', 'inbound_token', 'InboundToken']) {
    const out = maskTokens({ [k]: TOK }) as Record<string, unknown>;
    assert.ok(!s(out).includes(TOK), k);
    assert.equal(out.has_token, true, k);
    assert.equal(out.webhook_token_masked, `****${TOK.slice(-4)}`, k);
  }
});

test('a key named token is masked inside a source- or trigger-like object only', () => {
  assert.ok(!s(maskTokens({ provider: 'catch_hook', token: TOK })).includes(TOK));
  assert.ok(!s(maskTokens({ kind: 'webhook', config: { source_id: 's', token: TOK } })).includes(TOK));
  assert.deepEqual(maskTokens({ token: 'page-cursor-1' }), { token: 'page-cursor-1' }, 'a plain cursor named token elsewhere stays');
});

test('inside arrays, items keep their parent key', () => {
  const out = s(maskTokens({ webhook_token: [TOK], inbound_address: [`${TOK}@inbound.example.com`] }));
  assert.ok(!out.includes(TOK), out);
});

test('/v1/hooks/ any case and after URL-decoding', () => {
  for (const v of [`https://x.example/v1/hooks/${TOK}`, `https://x.example/V1/HOOKS/${TOK}?test=1`, `https%3A%2F%2Fx.example%2Fv1%2Fhooks%2F${TOK}`, `https://x.example/v1%2Fhooks%2F${TOK}`]) {
    const out = maskTokens({ prod_url: v }) as { prod_url: string };
    assert.ok(!out.prod_url.includes(TOK), v);
    assert.match(out.prod_url, /\/v1\/hooks\/\*{4}WXYZ/i, v);
  }
});

test('URL userinfo and secret-named query values are masked; keys, host and path stay', () => {
  const out = (maskTokens({ url: `https://user:${TOK}@api.example.com/feed?limit=5&api_key=${TOK}&Signature=${TOK}&token=${TOK}&secret=${TOK}&masked=${TOK}` }) as { url: string }).url;
  assert.ok(!out.includes(TOK), out);
  assert.equal(out, 'https://****@api.example.com/feed?limit=5&api_key=****&Signature=****&token=****&secret=****&masked=****');
});

test('an upstream webhook_token_masked is never trusted: recomputed / re-masked', () => {
  const out = maskTokens({ id: 'x', has_token: true, webhook_token_masked: TOK }) as Record<string, unknown>;
  assert.equal(out.webhook_token_masked, `****${TOK.slice(-4)}`);
  const ok = maskTokens({ webhook_token_masked: '****WXYZ', has_token: true }) as Record<string, unknown>;
  assert.equal(ok.webhook_token_masked, '****WXYZ');
  const sneaky = maskTokens({ webhook_token: TOK, webhook_token_masked: `****${TOK}` }) as Record<string, unknown>;
  assert.equal(sneaky.webhook_token_masked, `****${TOK.slice(-4)}`, 'recomputed from the token, upstream value dropped');
});

test('a hook segment starting with **** but longer than the mask form is masked again', () => {
  const out = (maskTokens({ u: `https://x.example/v1/hooks/****${TOK}` }) as { u: string }).u;
  assert.equal(out, 'https://x.example/v1/hooks/****WXYZ');
  assert.equal((maskTokens({ u: 'https://x.example/v1/hooks/****WXYZ' }) as { u: string }).u, 'https://x.example/v1/hooks/****WXYZ');
});

test('a value shorter than 12 characters shows no characters', () => {
  assert.equal(maskTok('zzshort123'), '****');
  assert.equal((maskTokens({ webhook_token: 'zzshort' }) as Record<string, unknown>).webhook_token_masked, '****');
  assert.equal((maskTokens({ u: '/v1/hooks/zzshort' }) as { u: string }).u, '/v1/hooks/****');
});

test('an email whose local part is token-shaped (32+ hex) is masked anywhere; an alias address is not', () => {
  const out = s(maskTokens({ envelope: { recipient: `${HEX}@inbound.example.com`, to: `Someone <${HEX}@inbound.example.com>` }, alias: 'team@inbound.example.com' }));
  assert.ok(!out.includes(HEX), out);
  assert.ok(out.includes('team@inbound.example.com'));
});

// ─── Flow tools ──────────────────────────────────────────────────────────────
const publishAnswer = {
  flow: { id: 'f1', flowKey: 'k', graph: { steps: [] } },
  triggers: [{ id: 't1', kind: 'webhook', config: { source_id: 's1', webhook_token: TOK, inbound_url: `https://listen.example.com/v1/hooks/${TOK}`, consumer_key: 'flow:x:k:webhook' } }],
  webhook: { prod_url: `https://listen.example.com/v1/hooks/${TOK}`, test_url: `https://listen.example.com/v1/hooks/${TOK}?test=1` },
};
test('lsp_flow_publish: trigger config and webhook URLs are masked; has_token shown', async () => {
  reply = { status: 200, body: publishAnswer };
  const out = text(await run(flow, 'lsp_flow_publish', { flow_key: 'k' }));
  assert.ok(!out.includes(TOK), 'no full token anywhere');
  const b = JSON.parse(out);
  assert.equal(b.triggers[0].config.has_token, true);
  assert.equal(b.webhook.prod_url, 'https://listen.example.com/v1/hooks/****WXYZ');
  assert.equal(b.webhook.test_url, 'https://listen.example.com/v1/hooks/****WXYZ?test=1');
});

test('lsp_flow_run / run_get / runs_list: the inbound envelope recipient is masked', async () => {
  const runRow = { id: 'r1', input: { source_id: 's1', envelope: { recipient: `${HEX}@inbound.example.com`, to: `${HEX}@inbound.example.com` } } };
  for (const [name, body, args] of [['lsp_flow_run', { run: runRow }, { flow_key: 'k' }], ['lsp_flow_run_get', { run: runRow, steps: [] }, { run_id: 'r1' }], ['lsp_flow_runs_list', { runs: [runRow] }, {}]] as const) {
    reply = { status: 200, body };
    assert.ok(!text(await run(flow, name, args)).includes(HEX), name);
  }
});

test('lsp_flow_get / lsp_flow_write / lsp_flow_list pass through the same helper', async () => {
  for (const [name, args] of [['lsp_flow_get', { flow_key: 'k' }], ['lsp_flow_write', { flow_key: 'k', name: 'k', graph: {} }], ['lsp_flow_list', {}]] as const) {
    reply = { status: 200, body: { flow: { graph: { note: `post to https://listen.example.com/v1/hooks/${TOK}` } } } };
    assert.ok(!text(await run(flow, name, args)).includes(TOK), name);
  }
});

// ─── list_tags ───────────────────────────────────────────────────────────────
test('lsp_listen_list_tags forwards only its schema arguments, and masks token-shaped addresses', async () => {
  reply = { status: 200, body: { tags: [{ id: 'g1', record: { envelope: { recipient: `${HEX}@inbound.example.com` } } }] } };
  const out = text(await run(listen, 'lsp_listen_list_tags', { consumer_key: 'c:k:p', since: '2026-01-01T00:00:00Z', tag: 'x', limit: 5, include: 'record', extra: 'y' }));
  const q = calls.at(-1)!.url.searchParams;
  assert.deepEqual([...q.keys()].sort(), ['consumer_key', 'limit', 'since', 'tag']);
  assert.ok(!out.includes(HEX));
});

// ─── error replies ───────────────────────────────────────────────────────────
test('a Listen / Flow error reply is masked (message and body)', async () => {
  reply = { status: 409, body: { error: `source exists at https://listen.example.com/v1/hooks/${TOK}`, webhookToken: TOK } };
  for (const [h, name, args] of [[listen, 'lsp_listen_list_sources', {}], [flow, 'lsp_flow_publish', { flow_key: 'k' }]] as const) {
    await assert.rejects(run(h, name, args), (e: Error & { body?: unknown }) => {
      assert.ok(!e.message.includes(TOK), e.message);
      assert.ok(!s(e.body).includes(TOK));
      return true;
    });
  }
});

test('a raw non-JSON error body is never returned whole: status + a fixed line', async () => {
  reply = { status: 502, body: null, raw: `<html>upstream said ${TOK}</html>` };
  await assert.rejects(run(listen, 'lsp_listen_list_sources'), (e: Error & { body?: unknown }) => {
    assert.ok(!e.message.includes(TOK) && !e.message.includes('<html>'), e.message);
    assert.ok(e.message.endsWith(`502: ${NON_JSON_ERROR}`), e.message);
    assert.equal(e.body, null);
    return true;
  });
});
