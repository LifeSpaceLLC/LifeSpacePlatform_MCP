// ClaudeCode 2026-12-02 02:56 PM PDT: OFFLINE tests of the Monitor read tools. Global fetch is
// replaced by a recorder; no network, no real token (a fixed placeholder bound via the Connect
// request context, which is what authFor() forwards).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.LSP_TOKEN;

type Rec = { method: string; url: URL; auth?: string };
const calls: Rec[] = [];
let reply: { status: number; body: unknown } = { status: 200, body: {} };
globalThis.fetch = (async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
  calls.push({ method: init?.method ?? 'GET', url: new URL(String(url)), auth: init?.headers?.Authorization });
  return new Response(JSON.stringify(reply.body), { status: reply.status });
}) as typeof fetch;

const { handlers, tools, MONITOR_NOT_FOUND } = await import('./monitor.js');
const { requestContext } = await import('../request-context.js');
const { SERVICES } = await import('../config.js');
const { TOOL_MODULE } = await import('../http/tools.js');

const PLACEHOLDER = 'offline.placeholder.jwt'; // not a credential
const SRC = '11111111-2222-4333-8444-555555555555';
const TEN = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const run = (name: string, args: unknown) => requestContext.run({ bearer: PLACEHOLDER }, () => handlers[name](args));
const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

beforeEach(() => {
  calls.length = 0;
  reply = { status: 200, body: {} };
});

test('five tools, all registered under the monitor module, base URL is Monitor', () => {
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['lsp_monitor_alert_explain', 'lsp_monitor_alerts', 'lsp_monitor_alerts_summary', 'lsp_monitor_lines', 'lsp_monitor_sources']);
  for (const n of names) assert.equal(TOOL_MODULE[n], 'monitor');
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false);
  assert.match(SERVICES.monitor.url, /^https:\/\//);
});

test('sources: GET /v1/sources, tenant passed through, caller JWT forwarded', async () => {
  await run('lsp_monitor_sources', {});
  await run('lsp_monitor_sources', { tenant: TEN });
  assert.equal(calls[0].url.pathname, '/v1/sources');
  assert.equal(calls[0].url.search, '');
  assert.equal(calls[1].url.searchParams.get('tenant'), TEN);
  assert.equal(calls[0].auth, `Bearer ${PLACEHOLDER}`);
});

test('alerts and summary: path + real query names', async () => {
  await run('lsp_monitor_alerts', { source_id: SRC, tenant: TEN, day: '2026-12-01', rule: 'scan', address: '203.0.113.5', level: 'page', from: '2026-12-01T00:00:00Z', to: '1764633600000', limit: 50 });
  const u = calls[0].url;
  assert.equal(u.pathname, `/v1/sources/${SRC}/alerts`);
  assert.deepEqual(Object.fromEntries(u.searchParams), { tenant: TEN, day: '2026-12-01', rule: 'scan', address: '203.0.113.5', level: 'page', from: '2026-12-01T00:00:00Z', to: '1764633600000', limit: '50' });
  await run('lsp_monitor_alerts_summary', { source_id: SRC, from: '2026-11-01T00:00:00Z' });
  assert.equal(calls[1].url.pathname, `/v1/sources/${SRC}/alerts/summary`);
  assert.deepEqual(Object.fromEntries(calls[1].url.searchParams), { from: '2026-11-01T00:00:00Z' });
});

test('lines: path_prefix → path, cursor and limit passed, next_cursor returned', async () => {
  reply = { status: 200, body: { lines: [{ path: '/x' }], next_cursor: 'abc' } };
  const r = await run('lsp_monitor_lines', { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T06:00:00Z', tenant: TEN, service: 'api', address: '203.0.113.5', status: '404', path_prefix: '/wp-', cursor: 'abc', limit: 1000 });
  const u = calls[0].url;
  assert.equal(u.pathname, `/v1/sources/${SRC}/lines`);
  assert.deepEqual(Object.fromEntries(u.searchParams), { from: '2026-12-01T00:00:00Z', to: '2026-12-01T06:00:00Z', tenant: TEN, service: 'api', address: '203.0.113.5', status: '404', path: '/wp-', limit: '1000', cursor: 'abc' });
  assert.equal(JSON.parse(text(r)).next_cursor, 'abc');
});

test('lines: client-side checks refuse before any request', async () => {
  const bad = [
    { source_id: SRC, from: '2026-12-01T00:00:00Z' }, // no to
    { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:01Z' }, // > 24 h
    { source_id: SRC, from: '2026-12-01T06:00:00Z', to: '2026-12-01T00:00:00Z' }, // reversed
    { source_id: 'not-a-uuid', from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z' },
    { source_id: SRC, from: 'yesterday', to: '2026-12-01T01:00:00Z' },
    { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z', limit: 1001 },
    { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z', tenant: 'x' },
    { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z', method: 'DELETE' }, // unknown key
  ];
  for (const a of bad) await assert.rejects(run('lsp_monitor_lines', a));
  assert.equal(calls.length, 0);
});

test('alert_explain: ref in path, address_scoped from the filter', async () => {
  reply = { status: 200, body: { alert: { id: 'x' }, filter: { address: '203.0.113.5' }, lines: [] } };
  const r1 = JSON.parse(text(await run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abcdef12', tenant: TEN })));
  assert.equal(calls[0].url.pathname, `/v1/sources/${SRC}/alerts/abcdef12/context`);
  assert.equal(calls[0].url.searchParams.get('tenant'), TEN);
  assert.equal(r1.address_scoped, true);
  reply = { status: 200, body: { alert: { id: 'x' }, filter: null, note: 'whole source', lines: [] } };
  const r2 = JSON.parse(text(await run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abcdef12' })));
  assert.equal(r2.address_scoped, false);
  await assert.rejects(run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abc' }));
  await assert.rejects(run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: '../settings' }));
  assert.equal(calls.length, 2);
});

test('a 404 on every route becomes the clear message', async () => {
  reply = { status: 404, body: { error: 'Not found' } };
  const cases: Array<[string, unknown]> = [
    ['lsp_monitor_sources', {}],
    ['lsp_monitor_alerts', { source_id: SRC }],
    ['lsp_monitor_alerts_summary', { source_id: SRC }],
    ['lsp_monitor_lines', { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z' }],
    ['lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abcdef12' }],
  ];
  for (const [name, args] of cases) {
    await assert.rejects(run(name, args), (e: Error) => e.message === MONITOR_NOT_FOUND);
  }
  reply = { status: 404, body: { error: 'Alert not found' } };
  await assert.rejects(run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abcdef12' }), (e: Error) => e.message.startsWith(MONITOR_NOT_FOUND) && e.message.includes('Alert not found'));
});

test('no tool sends anything but GET', async () => {
  await run('lsp_monitor_sources', {});
  await run('lsp_monitor_alerts', { source_id: SRC });
  await run('lsp_monitor_alerts_summary', { source_id: SRC });
  await run('lsp_monitor_lines', { source_id: SRC, from: '2026-12-01T00:00:00Z', to: '2026-12-01T01:00:00Z' });
  await run('lsp_monitor_alert_explain', { source_id: SRC, alert_ref: 'abcdef12' });
  assert.equal(calls.length, 5);
  for (const c of calls) assert.equal(c.method, 'GET');
});
