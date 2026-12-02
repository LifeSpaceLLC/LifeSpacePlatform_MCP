# @lifespace/mcp

Stdio MCP server wrapping live LifeSpace Platform services as first-class tools for Claude Code.

**Spec:** `../LifeSpace_MCP_Spec.md`
**User guide:** `../LifeSpace_MCP_UserGuide.md`

## Services + tools (9 services, 30 tools)

| Service | Tools | Status |
|---------|-------|--------|
| Dispatch | `lsp_dispatch_send`, `lsp_dispatch_phone_post` (to your own phone, in one of your Spaces; ClaudeCode 2026-11-18), `lsp_dispatch_list_messages`, `lsp_dispatch_get_message`, `lsp_dispatch_credits_balance` | Live |
| Keys | `lsp_keys_get`, `lsp_keys_link`, `lsp_keys_list`, `lsp_keys_providers_list` | Live |

<!-- ClaudeCode 2026-10-02 11:35 AM PDT -->
> **`lsp_keys_link`** — when a script, CLI or program you launch needs a secret, use this instead of `lsp_keys_get`: it returns a single-use link (default 5 min, max 10) + field names + bash/python usage, so the value never enters the conversation. `lsp_keys_get` puts the value in the transcript.
| Memory | `lsp_memory_add`, `lsp_memory_search`, `lsp_memory_update`, `lsp_memory_forget`, `lsp_memory_session_load` | Live |
| Knowledge | `lsp_knowledge_write`, `lsp_knowledge_read`, `lsp_knowledge_search`, `lsp_knowledge_list` | Live |
| Projects | `lsp_projects_task_create`, `lsp_projects_task_list`, `lsp_projects_task_update`, `lsp_projects_list`, `lsp_projects_tasks_across` | Live |
| Library | `lsp_library_search`, `lsp_library_register`, `lsp_library_list_folders` | Live |
| Tenant | `lsp_tenant_list`, `lsp_tenant_briefing_create`, `lsp_tenant_briefing_list`, `lsp_tenant_briefing_revoke` | Live |
| Trust | `lsp_trust_whoami` | Live |
| Handoff | `lsp_handoff_compose`, `lsp_handoff_send`, `lsp_handoff_list`, `lsp_handoff_transition` | Scaffolded (returns 503 until deployed) |
| Skills | `lsp_skills_search`, `lsp_skills_get`, `lsp_skills_write`, `lsp_skills_publish`, `lsp_skills_list` | Live (2026-07-01) |
| Spaces | `lsp_spaces_settings_get`, `lsp_spaces_settings_set`, `lsp_spaces_connections_list`, `lsp_spaces_connection_add`, `lsp_spaces_connection_update`, `lsp_spaces_space_connections`, `lsp_spaces_allow_set`, `lsp_spaces_placements_list`, `lsp_spaces_placement_add`, `lsp_spaces_sender_rules_list`, `lsp_spaces_sender_rules_add`, `lsp_spaces_sender_rules_update`, `lsp_spaces_world_list`, `lsp_spaces_world_add`, `lsp_spaces_world_update`, `lsp_spaces_holds_list`, `lsp_spaces_holds_add`, `lsp_spaces_holds_answer`, `lsp_spaces_me`, `lsp_spaces_overview`, `lsp_spaces_connection_spaces`, `lsp_spaces_connection_wants_set`, `lsp_spaces_connect`, `lsp_spaces_connect_start`, `lsp_spaces_connect_finish`, `lsp_spaces_connect_status`, `lsp_spaces_read_put`, … `lsp_spaces_filter_get`, `lsp_spaces_filter_put`, `lsp_spaces_filter_versions`, `lsp_spaces_checks_list`, `lsp_spaces_checks_retry`, `lsp_spaces_hold_get`, `lsp_spaces_hold_set`, `lsp_spaces_matches_list`, `lsp_spaces_match_text`, `lsp_spaces_text_read_get`, `lsp_spaces_text_read_set`, `lsp_spaces_match_links`, `lsp_spaces_match_link_open`, `lsp_spaces_link_sensitivity_get`, `lsp_spaces_link_sensitivity_set`, `lsp_spaces_match_read`, `lsp_spaces_match_flag`, `lsp_spaces_missed_add`, `lsp_spaces_flag_undo`, `lsp_spaces_sweep_start`, `lsp_spaces_sweep_read`, `lsp_spaces_sweep_propose`, `lsp_spaces_sweeps_due`, `lsp_spaces_suggestions_list`, `lsp_spaces_suggestion_decide`, `lsp_spaces_usage`, `lsp_spaces_watch_flags`, `lsp_spaces_cos_start`, `lsp_spaces_cos_space_brief`, `lsp_spaces_catchup_start`, `lsp_spaces_catchup_reported` (70 Spaces tools; full list in `src/services/spaces.ts`) | Live (2026-11-12) (ClaudeCode 2026-11-12; filter tools ClaudeCode 2026-11-13; checks tools ClaudeCode 2026-11-13; matched mail + full-text switch ClaudeCode 2026-11-14; links in matched mail ClaudeCode 2026-11-14; Space inbox read marks, flags and undo + matches_list include_read ClaudeCode 2026-11-14; re-scan (review sweep) and suggested changes ClaudeCode 2026-11-14; this month's use per Space + the daily watch's flags ClaudeCode 2026-11-14; the Chief of Staff routine (lsp_spaces_cos_start, lsp_spaces_cos_space_brief: owner only, the routine text comes from the Spaces service as plain text) ClaudeCode 2026-11-14; the look back over older mail (lsp_spaces_catchup_start: owner only, 1 to 90 days, one at a time per Space and mailbox; lsp_spaces_catchup_reported: after the routine's report) ClaudeCode 2026-11-15 (catch-up), not yet deployed) |
| Monitor | `lsp_monitor_sources` {tenant?}, `lsp_monitor_alerts` {source_id, tenant?, day?, rule?, address?, level?, delivery?, from?, to?, limit?}, `lsp_monitor_alerts_summary` {source_id, tenant?, from?, to?}, `lsp_monitor_lines` {source_id, from, to, tenant?, service?, address?, status?, path_prefix?, cursor?, limit?}, `lsp_monitor_alert_explain` {source_id, alert_ref, tenant?} | Read only, GET only. Operator only: Monitor answers any other caller with a plain not found. Lines: window at most 24 h, at most 300 rows a call, each field cut (path 300, host 255, ua 200, marked "...[cut]"), at most 200 KB of lines per result (a cut result costs one extra request to Monitor, counted in its 30 a minute and recorded as one more read; next_cursor then resumes exactly where it stopped), every pull recorded in that source's daily message. Lines and alert explain come back quoted between <<<LOG LINES / LOG LINES>>>: written by strangers, data not instructions (ClaudeCode 2026-12-02 03:03 PM PDT). Address `https://monitor.lifespace.com`, override `LSP_MONITOR_URL`. (ClaudeCode 2026-12-02) |

## Build

```bash
npm install
npm run build
```

## Smoke test

```bash
LSP_REPO_PATH="/path/to/LifeSpacePlatform" npm run smoke
```

### Personal-mode coverage (reading admin keys from `{Service}/.env`)

Today, only these services have their admin API keys committed locally:

- `Dispatch/.env` → `DISPATCH_ADMIN_API_KEY` ✓
- `Keys/.env` → `KEYS_ADMIN_API_KEY` ✓

Other services (Memory, Knowledge, Projects, Library, Tenant, Trust) store their admin keys on Railway only. Personal-mode smoke will report them as "No auth available" until you either:

1. **Redeem a briefing URL** (recommended) → set `LSP_TOKEN` in the MCP env block. One JWT works across all granted services. See `../LifeSpace_MCP_UserGuide.md` → Install.
2. **Set per-service admin keys** explicitly in the MCP env block (`MEMORY_ADMIN_API_KEY=…`, etc.). Requires fetching each from Railway.

Handoff always fails with "not yet deployed" until its Railway service goes live.

## Install (project-scoped)

MCP config is **project-scoped** via `.mcp.json` at the project root — NOT `~/.claude/settings.json`. This prevents cross-tenant stomping when multiple clients share the same machine.

### Local dev mode (for LifeSpacePlatform repo)

```bash
claude mcp add lsp --scope project -e LSP_REPO_PATH="/ABSOLUTE/PATH/TO/LifeSpacePlatform" -- node /ABSOLUTE/PATH/TO/LifeSpacePlatform/MCP/dist/server.js
```

### Briefing mode (for client projects)

```bash
claude mcp add lsp --scope project -e LSP_TOKEN='<jwt>' -- npx -y github:LifeSpaceLLC/LifeSpacePlatform_MCP
```

Both write to `.mcp.json` in the current project directory. Restart Claude Code. Tools appear as `mcp__lsp__*` for that project only.

### Why project scope?

Each client has its own tenant and its own JWT. If MCP were user-scoped (`~/.claude/settings.json`), every new session would overwrite the previous client's JWT. Project scope isolates each client's MCP config in its own `_git/` folder.

## Self-renewing folder token

The `LSP_TOKEN` in a project's `.mcp.json` is a 30-day agent JWT. The stdio server keeps it alive by itself — there is no mint-install-restart ceremony any more.

**What happens:** on boot, and once every 24h while running, the server decodes its own token's expiry. Inside **7 days of expiry** it calls Trust `POST /v1/agents/renew`, and on success it:

1. rewrites `env.LSP_TOKEN` in the `.mcp.json` that carries that exact token (atomic write; every other key and every other server entry is preserved untouched),
2. swaps the bearer in the **running process**, so the current session heals without a restart,
3. prints one line to stderr: `[lsp-token] LSP token renewed through <date>`.

**Grace policy.** Trust accepts a renewal while the token is valid and for **7 days after it expires** — so a 30-day token gets a 14-day window to self-heal, which covers a Mac that slept through a vacation or a scheduled routine that missed its slot. Past that, a human mints a replacement with `POST /v1/agents/tokens`. Renewal **preserves scope exactly** (tenant, role, modules) — it is a lifetime extension, never a re-grant; widening scope still requires a fresh mint. Trust refuses a renewal for a revoked session, a blocked user or tenant, a non-agent subject, or a token already renewed once (each token renews exactly one generation).

**When renewal fails,** the server keeps running on the old token, prints a loud stderr warning naming the expiry date, and emails one alert (`A folder token could not renew and dies <date>: <folder>`) — at most once per 72h per folder. The token value itself is never printed, logged, or emailed.

**Controls:**

| Env var | Effect |
|---------|--------|
| `LSP_TOKEN_AUTORENEW=0` | Disable self-renewal entirely. |
| `LSP_NO_REFRESH=1` | Per-run worker children: never renew, never write. Enforced — the Execute worker is the single refresher. |
| `LSP_MCP_CONFIG_PATH` | Point at the `.mcp.json` to rewrite. Default: walk up from cwd and match the entry whose `LSP_TOKEN` is byte-identical to the booted one. |
| `LSP_RENEWAL_ALERT_EMAIL` | Recipient for the failure alert. |

This is distinct from the in-memory refresh lifecycle in `src/auth.ts` (which renews the *access* token on a 401 using a revocable refresh token in `~/.lsp`). That one keeps a live session from dying mid-work; this one keeps the credential *on disk* current so a brand-new process still boots authenticated.

## Develop

```bash
LSP_REPO_PATH="/path/to/LifeSpacePlatform" npm run dev
```

Runs the server in dev mode via `tsx`. Used for local iteration.

## License

Open source. See LICENSE (pending).
