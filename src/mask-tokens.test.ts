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

const { maskShapes, maskFlowAnswer, maskListenAnswer, holdsMaskedValue, LISTEN_INBOUND_DOMAIN, inboundDomainFrom, maskedInboundRe, maskInboundAddresses } = await import('./mask-tokens.js');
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
  assert.equal(maskShapes(`Name <${TOK}@INBOUND.lifespace.com>`), `Name <****${tail}@INBOUND.lifespace.com>`, 'the domain text stays as written');
  assert.equal(maskShapes(`Write to ${TOK}@inbound.lifespace.com.`), `Write to ****${tail}@inbound.lifespace.com.`);
  // not the exact shapes → untouched
  for (const s of [`/v1/hooks/${TOK}ab`, `/v1/hooks/${TOK.slice(0, 40)}`, `x${TOK}@inbound.lifespace.com`, `${TOK}@inbound.lifespace.com.evil`, `${TOK}@example.com`, `/v2/hooks/${TOK}`]) {
    assert.equal(maskShapes(s), s, s);
  }
});

test('a 300 KB string (base64-like, no breaks) masks in under 50 ms', () => {
  const big = randomBytes(225 * 1024).toString('base64'); // ~300 KB, one unbroken run
  assert.ok(big.length >= 300 * 1024);
  const t0 = performance.now();
  const out = maskFlowAnswer({ body: `${big} /v1/hooks/${TOK} ${big}@x` });
  const ms = performance.now() - t0;
  assert.ok(ms < 50, `${ms.toFixed(1)} ms`);
  assert.ok(!JSON.stringify(out).includes(TOK), 'the hooks path is still masked over the guard size');
  const t1 = performance.now();
  maskListenAnswer({ inbound_address: big, text: `${'a'.repeat(300 * 1024)}@` });
  const hexRun = 'a'.repeat(300 * 1024) + `@${LISTEN_INBOUND_DOMAIN}`; // the worst case for the address scan
  const masked = maskShapes(`${hexRun} ${'f'.repeat(300 * 1024)}@${LISTEN_INBOUND_DOMAIN} ${TOK}@${LISTEN_INBOUND_DOMAIN}`);
  assert.ok(performance.now() - t1 < 50, 'address scan is one pass');
  assert.ok(masked.includes(`${'a'.repeat(48)}@`), 'a long hex run is not an exact 48-hex local part: left as is');
  assert.ok(!masked.includes(TOK), 'an exact token address at the end of 600 KB is masked');
});

test('long strings: the inbound address is checked too (no size guard)', () => {
  const pad = 'x'.repeat(9 * 1024);
  const out = maskShapes(`${pad} /v1/hooks/${TOK} ${TOK}@inbound.lifespace.com ${pad}`);
  assert.ok(out.includes(`/v1/hooks/****${tail}`));
  assert.ok(out.includes(`****${tail}@inbound.lifespace.com`));
  assert.ok(!out.includes(TOK));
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

// ─── follow-up ────────────────────────────────────────────────────────────────
test('the inbound domain comes from configuration (LSP_LISTEN_INBOUND_DOMAIN), default today\'s value', async () => {
  assert.equal(LISTEN_INBOUND_DOMAIN, 'inbound.lifespace.com');
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const here = fileURLToPath(new URL('./mask-tokens.ts', import.meta.url));
  const code = `const m = await import(${JSON.stringify('file://' + here)}); console.log(m.maskShapes('${TOK}@mail.example.test ${TOK}@inbound.lifespace.com'));`;
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env: { PATH: process.env.PATH, LSP_LISTEN_INBOUND_DOMAIN: 'Mail.Example.test' }, encoding: 'utf8', cwd: fileURLToPath(new URL('..', import.meta.url)) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), `****${tail}@mail.example.test ${TOK}@inbound.lifespace.com`);
});

test('run answers: webhookToken / webhook_token / inbound_url FIELDS masked anywhere; other fields untouched', async () => {
  const shortish = 'zzmadeupnothex0123456789'; // a made-up, non-hex value: only the field name catches it
  const step = { output: { sources: [{ id: 's1', webhookToken: shortish, webhook_token: TOK, inbound_url: `https://listen.lifespace.com/v1/hooks/${shortish}?x=1`, note: shortish }] } };
  for (const [name, body, args] of [['lsp_flow_run_get', { run: { id: 'r1' }, steps: [step] }, { run_id: 'r1' }], ['lsp_flow_runs_list', { runs: [{ id: 'r1', output: step.output }] }, {}], ['lsp_flow_run', { run: { id: 'r1', output: step.output } }, { flow_key: 'k' }]] as const) {
    reply = { status: 200, body };
    const out = text(await run(flow, name, args));
    assert.ok(!out.includes(TOK), name);
    const o = JSON.parse(out);
    const src = (o.steps?.[0]?.output ?? o.runs?.[0]?.output ?? o.run?.output).sources[0];
    assert.equal(src.webhookToken, shortish, `${name}: a value that is not 48 hex is left untouched`);
    assert.equal(src.webhook_token, `****${tail}`, `${name}: a 48-hex value is masked`);
    assert.equal(src.inbound_url, `https://listen.lifespace.com/v1/hooks/****${shortish.slice(-4)}?x=1`, name);
    assert.equal(src.note, shortish, `${name}: other fields untouched`);
  }
});

test('the run-field rule is NOT applied to a flow graph (read-then-write stays byte-identical)', async () => {
  const body = { flow: { graph: { bindings: [{ kind: 'webhook', config: { webhook_token: 'zz-not-a-listen-token', inbound_url: 'https://x.example/v1/hooks/zzabc' } }] } } };
  reply = { status: 200, body };
  assert.equal(text(await run(flow, 'lsp_flow_get', { flow_key: 'k' })), JSON.stringify(body, null, 2));
});

test('holdsMaskedValue refuses hand-edited masks: 3+ stars, percent-encoded stars', async () => {
  for (const v of ['https://listen.lifespace.com/v1/hooks/***abcd', 'https://listen.lifespace.com/v1/hooks/*****', 'https://listen.lifespace.com/v1/hooks/%2A%2A%2Aabcd', 'https://listen.lifespace.com/v1/hooks/%2a%2a%2a%2a', '***abcd@inbound.lifespace.com', '%2A%2A%2A%2Aabcd@INBOUND.lifespace.com']) {
    assert.equal(holdsMaskedValue({ graph: { url: v } }), true, v);
    const before = calls.length;
    const r = await run(flow, 'lsp_flow_write', { flow_key: 'k', name: 'k', graph: { steps: [{ id: 'a', config: { url: v } }] } });
    assert.equal(r.isError, true, v);
    assert.equal(calls.length, before, `${v}: nothing sent`);
  }
  for (const v of ['https://x.example/v1/hooks/**', 'a**b@inbound.lifespace.com', 'https://x.example/v1/hooks/abc']) assert.equal(holdsMaskedValue({ v }), false, v);
});

test('the three tools not covered before: lsp_flow_list, lsp_flow_write\'s ANSWER, lsp_listen_replay', async () => {
  reply = { status: 200, body: { flows: [{ note: `https://listen.lifespace.com/v1/hooks/${TOK}` }] } };
  assert.ok(!text(await run(flow, 'lsp_flow_list')).includes(TOK));
  reply = { status: 201, body: { flow: { note: `${TOK}@inbound.lifespace.com` } } };
  const w = await run(flow, 'lsp_flow_write', { flow_key: 'k', name: 'k', graph: { steps: [] } });
  assert.ok(!text(w).includes(TOK));
  reply = { status: 200, body: { ok: true, stats: { note: `/v1/hooks/${TOK}` }, source: { webhookToken: TOK } } };
  const r = JSON.parse(text(await run(listen, 'lsp_listen_replay', { source_id: 's1' })));
  assert.ok(!JSON.stringify(r).includes(TOK));
  assert.equal(r.source.has_token, true);
});

test('a Listen error uses the Listen masking (token FIELDS too, not only the shapes)', async () => {
  reply = { status: 409, body: { error: 'conflict', source: { webhookToken: 'zzmadeupnothex0123456789', webhookSecretLabel: 'zz-label' } } };
  await assert.rejects(run(listen, 'lsp_listen_list_sources'), (e: Error & { body?: { source: Record<string, unknown> } }) => {
    assert.equal(e.body!.source.has_token, true);
    assert.ok(!('webhookToken' in e.body!.source));
    assert.equal(e.body!.source.has_webhook_secret, true);
    assert.ok(!JSON.stringify(e.body).includes('zz-label'));
    return true;
  });
});

test('list_sources shows has_webhook_secret, never the label', async () => {
  reply = { status: 200, body: [{ id: 's1', webhookSecretLabel: 'zz-made-up-label' }, { id: 's2', webhookSecretLabel: null }] };
  const rows = JSON.parse(text(await run(listen, 'lsp_listen_list_sources'))) as Array<Record<string, unknown>>;
  assert.equal(rows[0].has_webhook_secret, true);
  assert.equal(rows[1].has_webhook_secret, false);
  assert.ok(!JSON.stringify(rows).includes('zz-made-up-label'));
  assert.ok(!('webhookSecretLabel' in rows[0]));
});

// ─── follow-up round 2 ────────────────────────────────────────────────────────
const onlyTokenDiffers = (input: string, out: string, tok: string) => {
  const i = input.indexOf(tok);
  assert.ok(i >= 0);
  assert.equal(out, input.slice(0, i) + `****${tok.slice(-4)}` + input.slice(i + tok.length), 'output differs from input ONLY in the token characters');
};
test('non-ASCII letters before an address (1, 5, 60 of them; incl. a capital dotted I) never shift the mask', () => {
  for (const n of [1, 5, 60]) {
    for (const ch of ['İ', 'ß', 'Ⅻ', 'é']) {
      const input = `To: ${ch.repeat(n)} Desk <${TOK}@inbound.lifespace.com> and more`;
      const out = maskShapes(input);
      assert.ok(!out.includes(TOK), `${n}×${ch}`);
      onlyTokenDiffers(input, out, TOK);
    }
  }
  // through a run answer (the review's reproduction)
  const env = { run: { input: { envelope: { to: `İİ Desk <${TOK}@inbound.lifespace.com>` } } } };
  assert.ok(!JSON.stringify(maskFlowAnswer(env)).includes(TOK));
});

test('an upper-case domain and upper-case hex are masked; only the token characters change', () => {
  const up = TOK.toUpperCase();
  for (const input of [`x ${TOK}@INBOUND.LIFESPACE.COM y`, `x ${up}@inbound.lifespace.com y`, `x ${up}@Inbound.LifeSpace.com.`]) {
    const tok = input.includes(up) ? up : TOK;
    const out = maskShapes(input);
    assert.ok(!out.includes(tok), input);
    onlyTokenDiffers(input, out, tok);
  }
});

test('48 NON-hex characters before the domain are not masked', () => {
  const nonHex = 'g'.repeat(48);
  const input = `${nonHex}@inbound.lifespace.com`;
  assert.equal(maskShapes(input), input);
  const mixed = `${TOK.slice(0, 47)}z@inbound.lifespace.com`;
  assert.equal(maskShapes(mixed), mixed);
});

test('the inbound domain setting: blank falls back to the default; dots are escaped; ASCII lower case', () => {
  assert.equal(inboundDomainFrom(undefined), 'inbound.lifespace.com');
  assert.equal(inboundDomainFrom('   '), 'inbound.lifespace.com');
  assert.equal(inboundDomainFrom(' In.Example.Test '), 'in.example.test');
  const re = maskedInboundRe('in.example.test');
  assert.equal(re.test('****abcd@in.example.test'), true);
  assert.equal(re.test('****abcd@inXexample.test'), false, 'a dot is a literal dot');
  assert.equal(maskInboundAddresses(`${TOK}@in.example.test`, 'In.Example.Test'), `****${tail}@in.example.test`);
  assert.equal(maskInboundAddresses(`${TOK}@inXexample.test`, 'in.example.test'), `${TOK}@inXexample.test`);
});

test('run fields: an inbound_url segment already in mask form is not masked again', async () => {
  reply = { status: 200, body: { run: { id: 'r1', output: { inbound_url: 'https://listen.lifespace.com/v1/hooks/****abcd' } } } };
  const o = JSON.parse(text(await run(flow, 'lsp_flow_run_get', { run_id: 'r1' })));
  assert.equal(o.run.output.inbound_url, 'https://listen.lifespace.com/v1/hooks/****abcd');
});
