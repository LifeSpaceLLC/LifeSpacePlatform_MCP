// -- ClaudeCode 2026-11-28 (reveal on POST, step 1): lsp_keys_link tells the AI to fetch the link with POST.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLinkResult } from './keys.js';

test('lsp_keys_link usage fetches with POST (curl -X POST; Python method="POST"), nothing else changes', () => {
  const r = buildLinkResult({ link: 'https://keys.example.test/share/lsk-share_x', expires_at: '2030-01-01T00:00:00Z', provider: 'custom', label: 'default', fields: ['api_key'] });
  assert.match(r.usage.bash_one_field, /curl -sf -X POST 'https:\/\/keys\.example\.test\/share\/lsk-share_x\?field=api_key'/);
  assert.match(r.usage.python_whole_bundle, /urllib\.request\.Request\(os\.environ\.pop\("LSP_KEY_LINK"\), method="POST"\)/);
  assert.ok(r.rules.some((x) => /POST/.test(x)));
  assert.equal(r.single_use, true);
});
