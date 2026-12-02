// -- ClaudeCode: LSP service config — URLs + per-service env var names for personal-mode auth.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { currentBearer } from './auth.js';
import { currentRequestBearer } from './request-context.js';

export type ServiceId =
  | 'dispatch'
  | 'keys'
  | 'memory'
  | 'knowledge'
  | 'projects'
  | 'library'
  | 'tenant'
  | 'trust'
  | 'handoff'
  | 'promote'
  | 'capture'
  | 'canvas'
  | 'calendar'
  | 'assistant'
  | 'listen'
  | 'skills'
  | 'agent'
  | 'flow'
  | 'tickets'
  | 'site'
  // -- ClaudeCode 2026-11-12 03:14 PM PST: Spaces (Chief of Staff) module.
  | 'spaces'
  // ClaudeCode 2026-12-02: Monitor (operator log pull, read only).
  | 'monitor';

export interface ServiceConfig {
  url: string;
  /** Env var name for personal-mode admin API key (read from {Service}/.env).
   *  ClaudeCode 2026-12-02 03:03 PM PDT: optional — a service with none (Monitor) takes only a
   *  Trust JWT (Connect request bearer or LSP_TOKEN), never an admin key. */
  personalEnvVar?: string;
  /** Directory name within the LifeSpacePlatform repo (for reading .env). */
  repoDir: string;
  /** Whether this service is currently deployed. Scaffolded-only services are flagged. */
  deployed: boolean;
}

export const SERVICES: Record<ServiceId, ServiceConfig> = {
  dispatch: {
    url: 'https://dispatch.lifespace.com',
    personalEnvVar: 'DISPATCH_ADMIN_API_KEY',
    repoDir: 'Dispatch',
    deployed: true,
  },
  keys: {
    url: 'https://keys.lifespace.com',
    personalEnvVar: 'KEYS_ADMIN_API_KEY',
    repoDir: 'Keys',
    deployed: true,
  },
  memory: {
    url: 'https://memory.lifespace.com',
    personalEnvVar: 'MEMORY_ADMIN_API_KEY',
    repoDir: 'Memory',
    deployed: true,
  },
  knowledge: {
    url: 'https://knowledge.lifespace.com',
    personalEnvVar: 'KNOWLEDGE_ADMIN_API_KEY',
    repoDir: 'Knowledge',
    deployed: true,
  },
  projects: {
    url: 'https://projects.lifespace.com',
    personalEnvVar: 'PROJECTS_ADMIN_API_KEY',
    repoDir: 'Projects',
    deployed: true,
  },
  library: {
    url: 'https://library.lifespace.com',
    personalEnvVar: 'LIBRARY_ADMIN_API_KEY',
    repoDir: 'Library',
    deployed: true,
  },
  tenant: {
    url: 'https://tenant.lifespace.com',
    personalEnvVar: 'TENANT_ADMIN_API_KEY',
    repoDir: 'Tenant',
    deployed: true,
  },
  trust: {
    url: 'https://trust.lifespace.com',
    personalEnvVar: 'TRUST_ADMIN_API_KEY',
    repoDir: 'Trust',
    deployed: true,
  },
  handoff: {
    url: 'https://handoff.lifespace.com',
    personalEnvVar: 'HANDOFF_ADMIN_API_KEY',
    repoDir: 'Handoff',
    deployed: true,
  },
  promote: {
    url: 'https://promote.lifespace.com',
    personalEnvVar: 'PROMOTE_ADMIN_API_KEY',
    repoDir: 'Promote',
    deployed: true,
  },
  capture: {
    url: 'https://capture.lifespace.com',
    personalEnvVar: 'CAPTURE_ADMIN_API_KEY',
    repoDir: 'Capture',
    deployed: true,
  },
  canvas: {
    url: 'https://canvas.lifespace.com',
    personalEnvVar: 'CANVAS_ADMIN_API_KEY',
    repoDir: 'Canvas',
    deployed: true,
  },
  calendar: {
    url: 'https://calendar.lifespace.com',
    personalEnvVar: 'CALENDAR_ADMIN_API_KEY',
    repoDir: 'Calendar',
    deployed: true,
  },
  assistant: {
    url: 'https://assistant.lifespace.com',
    personalEnvVar: 'ASSISTANT_ADMIN_API_KEY',
    repoDir: 'Assistant',
    deployed: true,
  },
  listen: {
    url: 'https://listen.lifespace.com',
    personalEnvVar: 'LISTEN_ADMIN_API_KEY',
    repoDir: 'Listen',
    deployed: true,
  },
  // -- ClaudeCode (2026-07-01): Skills — versioned agent-skill registry.
  // Custom domain live (cert issued 2026-07-01). Override via LSP_SKILLS_URL.
  skills: {
    url: process.env.LSP_SKILLS_URL ?? 'https://skills.lifespace.com',
    personalEnvVar: 'SKILLS_ADMIN_API_KEY',
    repoDir: 'Skills',
    deployed: true,
  },
  // -- ClaudeCode (2026-07-01): Agent — machine-claimable envelope work queue.
  // Custom domain live (cert VALID 2026-07-01). Override via LSP_AGENT_URL.
  agent: {
    url: process.env.LSP_AGENT_URL ?? 'https://agent.lifespace.com',
    personalEnvVar: 'AGENT_ADMIN_API_KEY',
    repoDir: 'Agent',
    deployed: true,
  },
  // -- ClaudeCode (2026-07-06): Flow — n8n-style orchestration engine. Live at
  // flow.lifespace.com (health 200). Override via LSP_FLOW_URL. Tool surface is
  // the run/read/author verbs the Agent + test harness need to exercise flows.
  flow: {
    url: process.env.LSP_FLOW_URL ?? 'https://flow.lifespace.com',
    personalEnvVar: 'FLOW_ADMIN_API_KEY',
    repoDir: 'Flow',
    deployed: true,
  },
  // -- ClaudeCode (2026-07-14): Tickets — AI-triaged support queue. Custom domain
  // tickets.lifespace.com cert still PENDING, so the railway URL is the default.
  // Override via LSP_TICKETS_URL once the cert lands.
  tickets: {
    url: process.env.LSP_TICKETS_URL ?? 'https://lifespace-tickets-production.up.railway.app',
    personalEnvVar: 'TICKETS_ADMIN_API_KEY',
    repoDir: 'Tickets',
    deployed: true,
  },
  // -- ClaudeCode (2026-07-24): Site — registry of the web surfaces the platform
  // can inspect, annotate and edit. Custom domain site.lifespace.com verified
  // live 2026-07-24 (cert valid). Override via LSP_SITE_URL.
  site: {
    url: process.env.LSP_SITE_URL ?? 'https://site.lifespace.com',
    personalEnvVar: 'SITE_ADMIN_API_KEY',
    repoDir: 'Site',
    deployed: true,
  },
  // -- ClaudeCode 2026-11-12 03:14 PM PST: Spaces — sub-tenants of a customer's
  // top tenant, shared vs isolated connections. Deployed and verified live
  // with sample data on 2026-11-12 (QA smoke run: 30 pass, 0 fail), so the tools
  // are switched on.
  // Override via LSP_SPACES_URL.
  spaces: {
    url: process.env.LSP_SPACES_URL ?? 'https://spaces.lifespace.com',
    personalEnvVar: 'SPACES_ADMIN_API_KEY',
    repoDir: 'Spaces',
    deployed: true,
  },
  // ClaudeCode 2026-12-02: Monitor — log watch for platform and customer servers. Read-only tools
  // (lsp_monitor_*). Every /v1 route takes only a root operator's Trust JWT; anyone else gets a
  // plain 404. Address monitor.lifespace.com per the Monitor docs (shipper + intake contract);
  // override via LSP_MONITOR_URL. No personalEnvVar (PR 67 review): Monitor refuses non-JWT
  // bearers, so there is no admin-key path to it.
  monitor: {
    url: process.env.LSP_MONITOR_URL ?? 'https://monitor.lifespace.com',
    repoDir: 'Monitor',
    deployed: true,
  },
};

const envFileCache = new Map<string, Record<string, string>>();

function parseDotEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadRepoEnv(repoDir: string): Record<string, string> {
  const repoPath = process.env.LSP_REPO_PATH;
  if (!repoPath) return {};
  const cacheKey = `${repoPath}:${repoDir}`;
  const hit = envFileCache.get(cacheKey);
  if (hit) return hit;
  const envPath = join(repoPath, repoDir, '.env');
  if (!existsSync(envPath)) {
    envFileCache.set(cacheKey, {});
    return {};
  }
  const parsed = parseDotEnv(readFileSync(envPath, 'utf8'));
  envFileCache.set(cacheKey, parsed);
  return parsed;
}

/**
 * Resolve auth for a given service.
 * Priority:
 * 1. LSP_TOKEN env var (briefing mode — single bearer JWT across all services)
 * 2. Per-service admin API key from process.env (e.g., LSP_DISPATCH_ADMIN_API_KEY)
 * 3. Per-service admin API key read from {LSP_REPO_PATH}/{Service}/.env (personal mode)
 */
export function authFor(service: ServiceId): string {
  // -- ClaudeCode (2026-07-08): HTTP transport (Connect) — the per-request Trust
  // JWT wins over everything. One process, many tenants: each downstream call is
  // authed as the user who made the /mcp request. Empty in stdio → falls through.
  const reqBearer = currentRequestBearer();
  if (reqBearer) return reqBearer;
  // -- ClaudeCode (2026-07-06): Trust Auth v2 — in token mode, prefer the
  // silent-refresh-managed bearer (live access token, falling back to the raw
  // LSP_TOKEN). currentBearer() never returns null while LSP_TOKEN is set.
  if (process.env.LSP_TOKEN) return currentBearer() ?? process.env.LSP_TOKEN;
  const cfg = SERVICES[service];
  // ClaudeCode 2026-12-02 03:03 PM PDT: a JWT-only service (no personalEnvVar) has no key fallback.
  if (!cfg.personalEnvVar) {
    throw new Error(`No auth available for ${service}. It takes only a sign-in token (LSP_TOKEN, or LifeSpace Connect).`);
  }
  const prefixed = process.env[`LSP_${cfg.personalEnvVar}`];
  if (prefixed) return prefixed;
  const direct = process.env[cfg.personalEnvVar];
  if (direct) return direct;
  const repoEnv = loadRepoEnv(cfg.repoDir);
  const fromRepo = repoEnv[cfg.personalEnvVar];
  if (fromRepo) return fromRepo;
  throw new Error(
    `No auth available for ${service}. Set LSP_TOKEN (briefing mode) or ${cfg.personalEnvVar} / LSP_${cfg.personalEnvVar} (personal mode), or set LSP_REPO_PATH to a LifeSpacePlatform checkout containing ${cfg.repoDir}/.env.`,
  );
}
