// -- ClaudeCode 2026-11-28 (security J2): Express `trust proxy` = 1 hop, so req.ip (which the MCP SDK's
// sign-in rate limits key on) is the edge-supplied address, never the caller-written left-most one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';

async function ipOf(trust: boolean | number, xff?: string, proto?: string) {
  const app = express();
  app.set('trust proxy', trust);
  app.get('/ip', (req, res) => { res.json({ ip: req.ip, protocol: req.protocol }); });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  const headers: Record<string, string> = {};
  if (xff) headers['x-forwarded-for'] = xff;
  if (proto) headers['x-forwarded-proto'] = proto;
  const r = await fetch(`http://127.0.0.1:${port}/ip`, { headers });
  const j = (await r.json()) as { ip: string; protocol: string };
  server.close();
  return j;
}

test('server-http.ts trusts exactly one hop', () => {
  const src = readFileSync(new URL('../server-http.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("app.set('trust proxy', 1);"));
  assert.ok(!src.includes("app.set('trust proxy', true)"));
});

test('one hop: a faked left-most entry is ignored; true took it (the bug)', async () => {
  assert.equal((await ipOf(1, '203.0.113.9, 198.51.100.7')).ip, '198.51.100.7');
  assert.equal((await ipOf(true, '203.0.113.9, 198.51.100.7')).ip, '203.0.113.9');
});

test('real users unchanged: a single entry, and https still recognised behind the edge', async () => {
  const r = await ipOf(1, '198.51.100.7', 'https');
  assert.equal(r.ip, '198.51.100.7');
  assert.equal(r.protocol, 'https');
});
