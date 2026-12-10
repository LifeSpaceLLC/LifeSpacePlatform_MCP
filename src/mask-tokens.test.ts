// -- ClaudeCode 2026-12-10 (mask source tokens, round 3): OFFLINE tests. Masking touches KNOWN places only: the two
// exact Listen shapes (a 48-hex /v1/hooks/ token, a 48-hex @inbound.lifespace.com address), Listen token fields,
// and the publish answer's trigger rows. Ordinary data comes back byte-identical; a masked value can never be
// saved; a 300 KB string masks fast. Global fetch is a recorder; no network. Every token is a made-up 48-hex
// value invented here; the bearer is a placeholder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

delete process.env.LSP_TOKEN;

let reply: { status: number; body: unknown; raw?: string } = { status: 200, body: {} };
const calls: Array<{ method: string; url: URL }> = [];
globalThis.fetch = (async (url: string, init?: { method?: string }) => {
  calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)) });
  return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { maskShapes, maskFlowAnswer, maskListenAnswer, holdsMaskedValue, STRING_GUARD_BYTES } = await import('./mask-tokens.js');
const { handlers: flow, MASKED_WRITE_REFUSED } = await import('./services/flow.js');
const { handlers: listen } = await import('./services/listen.js');
const { handlers: projects } = await import('./services/projects.js');
const { requestContext } = await import('./request-context.js');
const { NON_JSON_ERROR, call } = await import('./client.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const hex48 = () => randomBytes(24).toString('hex');
const TOK = hex48();
const run = (h: Record<string, (a: unknown) => Promise<unknown>>, name: string, args: unknown = {}) =>
  requestContext.run({ bearer: PLACEHOLDER }, () => h[name](args)) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;
const tail = TOK.slice(-4);

// ─── the two shapes ──────────────────────────────────────────────────────────
test('the hooks path and the inbound address are masked; look-alikes are not', () => {
  assert.equal(maskShapes(`https://listen.lifespace.com/v1/hooks/${TOK}?test=1`), `https://listen.lifespace.com/v1/hooks/****${tail}?test=1`);
  assert.equal(maskShapes(`Mail ${TOK}@inbound.lifespace.com now`), `Mail ****${tail}@inbound.lifespace.com now`);
  assert.equal(maskShapes(`Name <${TOK}@INBOUND.lifespace.com>`), `Name <****${tail}@inbound.lifespace.com>`);
  assert.equal(maskShapes(`Write to ${TOK}@inbound.lifespace.com.`), `Write to ****${tail}@inbound.lifespace.com.`);
  // not the exact shapes → untouched
  for (const s of [`/v1/hooks/${TOK}ab`, `/v1/hooks/${TOK.slice(0, 40)}`, `x${TOK}@inbound.lifespace.com`, `${TOK}@inbound.lifespace.com.evil`, `${TOK}@example.com`, `/v2/hooks/${TOK}`]) {
    assert.equal(maskShapes(s), s, s);
  }
});

test('a 300 KB string (base64-like, no breaks) masks in under 50 ms', () => {
  const big = randomBytes(225 * 1024).toString('base64'); // ~300 KB, one unbroken run
  assert.ok(big.length >= 300 * 1024 && big.length > STRING_GUARD_BYTES);
  const t0 = performance.now();
  const out = maskFlowAnswer({ body: `${big} /v1/hooks/${TOK} ${big}@x` });
  const ms = performance.now() - t0;
  assert.ok(ms < 50, `${ms.toFixed(1)} ms`);
  assert.ok(!JSON.stringify(out).includes(TOK), 'the hooks path is still masked over the guard size');
  const t1 = performance.now();
  maskListenAnswer({ inbound_address: big, text: `${'a'.repeat(300 * 1024)}@` });
  assert.ok(performance.now() - t1 < 50);
});

test('over the guard size only the hooks path is checked (knowingly: an inbound address there is left)', () => {
  const pad = 'x'.repeat(STRING_GUARD_BYTES + 1);
  const out = maskShapes(`${pad} /v1/hooks/${TOK} ${TOK}@inbound.lifespace.com`);
  assert.ok(out.includes(`/v1/hooks/****${tail}`));
  assert.ok(out.includes(`${TOK}@inbound.lifespace.com`), 'address check skipped over the guard');
});

// ─── Flow answers: byte-identical ordinary data ─────────────────────────────
const ordinaryGraph = {
  trigger: { type: 'webhook' },
  steps: [
    { id: 'a', type: 'http.request', kind: 'webhook', token: 'page-cursor-1', config: { url: 'https://api.example.com/x?key=status&flow_key=intake&token=abc&signature=s', headers: { Authorization: '={{ $keys.crm.token }}' } } },
    { id: 'b', type: 'transform', config: { expr: "items[?status=='open' && contains(tags, 'x')].{id: id, to: email}" } },
    { id: 'c', type: 'db', config: { dsn: 'postgres://user:pw@db.example.com:5432/app', ssh: 'ssh://git@host.example.com/repo' } },
    { id: 'd', type: 'note', config: { text: 'https%3A%2F%2Fx.example%2Fv1%2Fhooks%2Fabc', email: `${'a'.repeat(40)}@example.com`, look: `/v1/hooks/${'z'.repeat(48)}` } },
  ],
  deep: JSON.parse('['.repeat(60) + '"deep"' + ']'.repeat(60)),
  bindings: [{ kind: 'webhook', config: { webhook_token: 'zz-not-a-listen-token', path: '/v1/hooks/' } }],
};
test('lsp_flow_get returns ordinary data BYTE-IDENTICAL', async () => {
  const body = { flow_key: 'k', versions: [{ graph: ordinaryGraph }], latest: { graph: ordinaryGraph } };
  reply = { status: 200, body };
  assert.equal(text(await run(flow, 'lsp_flow_get', { flow_key: 'k' })), JSON.stringify(body, null, 2));
});

test('lsp_flow_publish: trigger config and webhook URLs are masked; has_token shown', async () => {
  reply = { status: 200, body: {
    flow: { id: 'f1', graph: ordinaryGraph },
    triggers: [{ id: 't1', kind: 'webhook', config: { source_id: 's1', webhook_token: TOK, inbound_url: `https://listen.lifespace.com/v1/hooks/${TOK}` } }, { id: 't2', kind: 'cron', config: { at: '0 * * * *' } }],
    webhook: { prod_url: `https://listen.lifespace.com/v1/hooks/${TOK}`, test_url: `https://listen.lifespace.com/v1/hooks/${TOK}?test=1` },
  } };
  const out = text(await run(flow, 'lsp_flow_publish', { flow_key: 'k' }));
  assert.ok(!out.includes(TOK));
  const b = JSON.parse(out);
  assert.deepEqual(b.triggers[0].config, { source_id: 's1', inbound_url: `https://listen.lifespace.com/v1/hooks/****${tail}`, has_token: true, webhook_token_masked: `****${tail}` });
  assert.deepEqual(b.triggers[1].config, { at: '0 * * * *' });
  assert.equal(b.webhook.test_url, `https://listen.lifespace.com/v1/hooks/****${tail}?test=1`);
  assert.deepEqual(b.flow.graph, ordinaryGraph, 'the graph inside the publish answer is untouched');
});

test('lsp_flow_run / run_get / runs_list: the inbound envelope recipient is masked', async () => {
  const runRow = { id: 'r1', input: { source_id: 's1', envelope: { recipient: `${TOK}@inbound.lifespace.com`, to: `Desk <${TOK}@inbound.lifespace.com>`, from: 'someone@example.com' } } };
  for (const [name, body, args] of [['lsp_flow_run', { run: runRow }, { flow_key: 'k' }], ['lsp_flow_run_get', { run: runRow }, { run_id: 'r1' }], ['lsp_flow_runs_list', { runs: [runRow] }, {}]] as const) {
    reply = { status: 200, body };
    const out = text(await run(flow, name, args));
    assert.ok(!out.includes(TOK), name);
    assert.ok(out.includes('someone@example.com'), name);
  }
});

// ─── the write refusal ───────────────────────────────────────────────────────
test('read-then-write: a graph holding a masked value is refused and nothing is sent', async () => {
  for (const masked of [`https://listen.lifespace.com/v1/hooks/****${tail}`, `****${tail}@inbound.lifespace.com`]) {
    const before = calls.length;
    const r = await run(flow, 'lsp_flow_write', { flow_key: 'k', name: 'k', graph: { steps: [{ id: 'a', type: 'http.request', config: { url: masked } }] } });
    assert.equal(r.isError, true);
    assert.match(text(r), new RegExp(MASKED_WRITE_REFUSED.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(calls.length, before, 'nothing sent');
  }
  reply = { status: 201, body: { flow: { graph: ordinaryGraph } } };
  const ok = await run(flow, 'lsp_flow_write', { flow_key: 'k', name: 'k', graph: ordinaryGraph });
  assert.ok(!ok.isError, 'an ordinary graph is written');
  assert.equal(holdsMaskedValue(ordinaryGraph), false);
});

// ─── Listen field masking ───────────────────────────────────────────────────
test('Listen token fields in any case; has_token recomputed', () => {
  for (const k of ['webhookToken', 'webhook_token', 'WEBHOOK_TOKEN', 'WebhookToken', 'inbound_token']) {
    const out = maskListenAnswer({ [k]: TOK, has_token: false }) as Record<string, unknown>;
    assert.ok(!JSON.stringify(out).includes(TOK), k);
    assert.equal(out.has_token, true, k);
    assert.equal(out.webhook_token_masked, `****${tail}`, k);
  }
  assert.deepEqual(maskListenAnswer({ token: 'cursor', kind: 'webhook' }), { token: 'cursor', kind: 'webhook' }, 'a bare token key is left alone');
  // The inbound_address FIELD is masked whatever the local part looks like (not only the 48-hex shape).
  assert.equal((maskListenAnswer({ inbound_address: 'zzmadeuplocalpart123456@inbound.lifespace.com' }) as Record<string, unknown>).inbound_address, '****3456@inbound.lifespace.com');
});

test('lsp_listen_list_tags forwards only its schema arguments, and masks token addresses', async () => {
  reply = { status: 200, body: { tags: [{ id: 'g1', record: { envelope: { recipient: `${TOK}@inbound.lifespace.com` } } }] } };
  const out = text(await run(listen, 'lsp_listen_list_tags', { consumer_key: 'c:k:p', since: '2026-01-01T00:00:00Z', tag: 'x', limit: 5, include: 'record', extra: 'y' }));
  assert.deepEqual([...calls.at(-1)!.url.searchParams.keys()].sort(), ['consumer_key', 'limit', 'since', 'tag']);
  assert.ok(!out.includes(TOK));
});

// ─── error replies ───────────────────────────────────────────────────────────
test('a Listen / Flow error reply is masked (message and body)', async () => {
  reply = { status: 409, body: { error: `source exists at https://listen.lifespace.com/v1/hooks/${TOK}`, webhookToken: TOK } };
  for (const [h, name, args] of [[listen, 'lsp_listen_list_sources', {}], [flow, 'lsp_flow_publish', { flow_key: 'k' }]] as const) {
    await assert.rejects(run(h, name, args), (e: Error & { body?: unknown }) => {
      assert.ok(!e.message.includes(TOK), e.message);
      assert.ok(!JSON.stringify(e.body).includes(`hooks/${TOK}`));
      return true;
    });
  }
});

test('another service\'s JSON error body is untouched', async () => {
  const body = { error: `conflict at /v1/hooks/${TOK}`, detail: { key: 'status', webhookToken: 'x' } };
  reply = { status: 409, body };
  await assert.rejects(requestContext.run({ bearer: PLACEHOLDER }, () => call('projects', '/v1/projects', 'GET')), (e: Error & { body?: unknown }) => {
    assert.deepEqual(e.body, body);
    assert.ok(e.message.includes(`/v1/hooks/${TOK}`));
    return true;
  });
  void projects;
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
