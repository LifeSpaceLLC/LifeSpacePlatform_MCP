// -- ClaudeCode 2026-12-10 (ATLAS Order B: Claude by chat): OFFLINE tests of the two ATLAS chat tools. Global fetch is replaced by a
// recorder and console.log is captured; no network, no real token (a fixed placeholder bound via the Connect request context).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.LSP_TOKEN;
delete process.env.LSP_CORRELATION_ID;

type Rec = { method: string; url: URL; headers: Record<string, string>; body?: string };
const calls: Rec[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };
globalThis.fetch = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
  calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)), headers: init?.headers ?? {}, body: init?.body });
  return new Response(JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { handlers, tools } = await import('./spaces.js');
const { requestContext } = await import('../request-context.js');
const { SERVICES } = await import('../config.js');
const { TOOL_MODULE, toolsForClaims } = await import('../http/tools.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const SPACE = '11111111-2222-4333-8444-555555555555';
const NUMBER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ADDR = '203.0.113.7'; // documentation range (RFC 5737)
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const logs: string[] = [];
const realLog = console.log;
async function run(name: string, args: unknown, clientAddr: string | null = ADDR) {
  logs.length = 0;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(' ')); };
  try {
    return await requestContext.run({ bearer: PLACEHOLDER, ...(clientAddr ? { clientAddr } : {}) }, () => handlers[name](args));
  } finally { console.log = realLog; }
}
const atlasLines = () => logs.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.event === 'atlas_chat_call');

beforeEach(() => { calls.length = 0; reply = { status: 200, body: {} }; });

test('two ATLAS chat tools, under the spaces module, closed schemas; a role-user without the spaces module does not see them', () => {
  for (const n of ['lsp_spaces_today', 'lsp_spaces_number_value_add']) {
    const t = tools.find((x) => x.name === n)!;
    assert.ok(t, n);
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(TOOL_MODULE[n], 'spaces');
    assert.equal(typeof handlers[n], 'function');
  }
  const atlasTools = tools.filter((t) => /atlas|today|number_value/.test(t.name)).map((t) => t.name).sort();
  assert.deepEqual(atlasTools, ['lsp_spaces_number_value_add', 'lsp_spaces_today']); // nothing else in ATLAS
  const names = toolsForClaims({ role: 'user', modules: ['memory'] }).map((t) => t.name);
  assert.equal(names.includes('lsp_spaces_today'), false);
});

test('lsp_spaces_today: GET /v1/atlas/chat/today, caller bearer forwarded, a fresh uuid correlation id, one log line with ids only', async () => {
  reply = { status: 200, body: { owner: true, spaces: [] } };
  const out = await run('lsp_spaces_today', {});
  assert.equal(out.isError, undefined);
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.method, 'GET');
  assert.equal(`${c.url.origin}${c.url.pathname}`, `${SERVICES.spaces.url}/v1/atlas/chat/today`);
  assert.equal(c.url.search, '');
  assert.equal(c.headers.Authorization, `Bearer ${PLACEHOLDER}`);
  assert.match(c.headers['X-Correlation-Id'], UUID_RE);
  const lines = atlasLines();
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), ['client_addr', 'correlation_id', 'event', 'tool']);
  assert.equal(lines[0].tool, 'lsp_spaces_today');
  assert.equal(lines[0].correlation_id, c.headers['X-Correlation-Id']);
  assert.equal(lines[0].client_addr, ADDR);
  assert.equal(logs.join('\n').includes(PLACEHOLDER), false);
  // A second call has its own id.
  await run('lsp_spaces_today', { space: SPACE });
  assert.notEqual(calls[1].headers['X-Correlation-Id'], c.headers['X-Correlation-Id']);
  assert.equal(calls[1].url.searchParams.get('space'), SPACE);
});

test('lsp_spaces_today: a bad space never reaches the service; an unknown property is refused', async () => {
  for (const args of [{ space: '../x' }, { space: 'abc' }, { other: 1 }]) {
    const out = await run('lsp_spaces_today', args).catch((e: Error) => ({ isError: true, content: [{ type: 'text' as const, text: e.message }] }));
    assert.equal(out.isError, true, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test('lsp_spaces_number_value_add: POST with value, source_label, as_of only (never source_kind); the log line carries no value or label', async () => {
  reply = { status: 201, body: { number: { id: NUMBER } } };
  await run('lsp_spaces_number_value_add', { space: SPACE, number_id: NUMBER, value: 987654.25, source_label: 'Sample sheet', as_of: '2026-12-10T09:00:00-08:00' });
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.method, 'POST');
  assert.equal(c.url.pathname, `/v1/atlas/chat/numbers/${NUMBER}/values`);
  assert.equal(c.url.searchParams.get('space'), SPACE);
  assert.deepEqual(JSON.parse(c.body!), { value: 987654.25, source_label: 'Sample sheet', as_of: '2026-12-10T09:00:00-08:00' });
  assert.match(c.headers['X-Correlation-Id'], UUID_RE);
  const lines = atlasLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].correlation_id, c.headers['X-Correlation-Id']);
  const text = logs.join('\n');
  for (const w of ['Sample', '987654', PLACEHOLDER]) assert.equal(text.includes(w), false, w);
  // source_kind is not a field of this tool.
  const sk = await run('lsp_spaces_number_value_add', { space: SPACE, number_id: NUMBER, value: 1, as_of: '2026-12-10T09:00:00Z', source_kind: 'typed' });
  assert.equal(sk.isError, true);
  assert.equal(calls.length, 1);
  // Path ids must be uuids.
  const bad = await run('lsp_spaces_number_value_add', { space: SPACE, number_id: '../x', value: 1, as_of: '2026-12-10T09:00:00Z' });
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 1);
});

test('stdio (no client address on the context): the line says stdio; a Spaces refusal surfaces as the error', async () => {
  reply = { status: 404, body: { error: 'Not found.' } };
  const out = await run('lsp_spaces_today', {}, null).catch((e: Error) => ({ isError: true, content: [{ type: 'text' as const, text: e.message }] }));
  assert.equal(atlasLines()[0].client_addr, 'stdio');
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /404: Not found\./);
});
