// ClaudeCode 2026-12-02 02:56 PM PDT: Monitor read tools (operator log pull).
// Greg: "I think we need to allow my AI to pull log files for analysis I don't trust the
// auto-dectction alone" and "...need AI to clarify but AI would need the logs".
//
// Real routes (read 2026-12-02 from Monitor src/service/app.ts, PR 20). All GET, all accept
// ?tenant=<descendant tenant uuid> (the server checks it):
//   GET /v1/sources                                   sources of the caller's tenant
//   GET /v1/sources/:id/alerts                        ?day= &rule= &address= &level= &delivery= &from= &to= &limit= (max 1000)
//   GET /v1/sources/:id/alerts/summary                ?from= &to=  counts by day, rule and address (default last 30 days)
//   GET /v1/sources/:id/lines                         ?from= &to= (24 h max) &service= &address= &status= &path= (prefix) &limit= (max 1000) &cursor=
//   GET /v1/sources/:id/alerts/:alertId/context       one alert + its stored lines (full id or first 8+ chars)
//
// Auth: the caller's own Trust JWT (authFor → currentRequestBearer in Connect). Every /v1 route
// accepts only a root operator; any refusal is the same plain 404 {"error":"Not found"}, so a 404
// on any route becomes one clear message (MONITOR_NOT_FOUND). READ ONLY: no tool sends anything but GET.
import type { ToolDef, ToolHandler } from '../types.js';
import { call, okText } from '../client.js';

export const MONITOR_NOT_FOUND =
  'Monitor answered not found: either the id is wrong, or this session is not allowed to read Monitor (operator only).';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const ALERT_REF = /^[0-9a-f-]{8,36}$/i;
const MAX_WINDOW_MS = 24 * 3_600_000;

/** ISO time (YYYY-MM-DDTHH:MM…) or epoch milliseconds (digits). Same rule as Monitor's own. */
function timeMs(v: string): number | undefined {
  if (v.length > 40) return undefined;
  if (/^\d{1,15}$/.test(v)) return Number(v);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

type Args = Record<string, unknown>;

function argsOf(args: unknown, allowed: string[]): Args {
  const a = (args ?? {}) as Args;
  if (typeof a !== 'object' || Array.isArray(a)) throw new Error('arguments must be an object');
  const extra = Object.keys(a).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`unknown argument(s): ${extra.join(', ')}`);
  return a;
}

function str(a: Args, key: string, required = false): string | undefined {
  const v = a[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new Error(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new Error(`${key} must be a string`);
  return v;
}

function uuid(a: Args, key: string, required = false): string | undefined {
  const v = str(a, key, required);
  if (v !== undefined && !UUID.test(v)) throw new Error(`${key} must be a uuid`);
  return v;
}

function time(a: Args, key: string, required = false): string | undefined {
  const v = a[key];
  const s = typeof v === 'number' ? String(v) : str(a, key, required);
  if (s !== undefined && timeMs(s) === undefined) throw new Error(`${key} must be an ISO time (e.g. 2026-12-02T08:00:00Z) or epoch milliseconds`);
  return s;
}

function int(a: Args, key: string, max: number): string | undefined {
  const v = a[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) throw new Error(`${key} must be a whole number from 1 to ${max}`);
  return String(v);
}

function sourcePath(id: string, rest = ''): string {
  return `/v1/sources/${encodeURIComponent(id)}${rest}`;
}

function withQuery(path: string, q: Record<string, string | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, v);
  const s = p.toString();
  return s ? `${path}?${s}` : path;
}

/** GET only. A 404 on any route becomes the one clear message. */
async function monitorGet(path: string): Promise<unknown> {
  try {
    return await call('monitor', path, 'GET');
  } catch (err) {
    const e = err as { status?: number; body?: unknown };
    if (e?.status === 404) {
      const said = e.body && typeof e.body === 'object' && 'error' in e.body ? String((e.body as { error: unknown }).error) : '';
      throw new Error(said && said !== 'Not found' ? `${MONITOR_NOT_FOUND} Monitor said: ${said}.` : MONITOR_NOT_FOUND);
    }
    if (e?.status === 429) throw new Error('Monitor: too many log pulls (30 a minute per caller). Wait a minute and try again.');
    throw err;
  }
}

const TENANT_PROP = {
  type: 'string',
  description:
    "Optional. A tenant uuid BELOW yours, to read that tenant's source. Leave out to read your own tenant. Monitor checks it; anything not allowed answers not found.",
};
const SOURCE_PROP = { type: 'string', description: 'Monitor source uuid (from lsp_monitor_sources).' };
const TIME_DESC = 'ISO time (e.g. 2026-12-02T08:00:00Z) or epoch milliseconds.';

export const tools: ToolDef[] = [
  {
    name: 'lsp_monitor_sources',
    description:
      'List the Monitor sources (the servers and services whose logs Monitor watches) for your tenant, or for a tenant below yours. Read only. Operator only: anyone else gets "not found".',
    inputSchema: {
      type: 'object',
      properties: { tenant: TENANT_PROP },
      additionalProperties: false,
    },
  },
  {
    name: 'lsp_monitor_alerts',
    description:
      'List the alerts Monitor raised for one source, newest first. Filter by day, rule, address, level, delivery, or a from/to time range. Default 200, at most 1000. Read only. Operator only.',
    inputSchema: {
      type: 'object',
      properties: {
        source_id: SOURCE_PROP,
        tenant: TENANT_PROP,
        day: { type: 'string', description: 'One day, YYYY-MM-DD.' },
        rule: { type: 'string', description: 'Only alerts of this rule.' },
        address: { type: 'string', description: 'Only alerts about this IP address.' },
        level: { type: 'string', description: 'Only alerts of this level (e.g. page, notice, count).' },
        delivery: { type: 'string', description: 'Only alerts with this delivery state.' },
        from: { type: 'string', description: `Start of the range. ${TIME_DESC}` },
        to: { type: 'string', description: `End of the range. ${TIME_DESC}` },
        limit: { type: 'number', description: 'Max alerts, 1 to 1000 (default 200).' },
      },
      required: ['source_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'lsp_monitor_alerts_summary',
    description:
      "Counts of one source's alerts by day, by rule, and the top addresses, for a time range (default: the last 30 days). Read only. Operator only.",
    inputSchema: {
      type: 'object',
      properties: {
        source_id: SOURCE_PROP,
        tenant: TENANT_PROP,
        from: { type: 'string', description: `Start of the range. ${TIME_DESC}` },
        to: { type: 'string', description: `End of the range. ${TIME_DESC}` },
      },
      required: ['source_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'lsp_monitor_lines',
    description:
      "Pull the stored log lines of one source for analysis (masked: time, method, host, path, status, address, user agent, size). from and to are required and at most 24 hours apart. At most 1000 rows per call (default 200); pass next_cursor back as cursor for the next page. Every pull is recorded and shows in that source's daily message. 30 pulls a minute. Read only. Operator only.",
    inputSchema: {
      type: 'object',
      properties: {
        source_id: SOURCE_PROP,
        from: { type: 'string', description: `Start of the window. ${TIME_DESC}` },
        to: { type: 'string', description: `End of the window, at most 24 hours after from. ${TIME_DESC}` },
        tenant: TENANT_PROP,
        service: { type: 'string', description: 'Only lines of this service name.' },
        address: { type: 'string', description: 'Only lines from this IP address.' },
        status: { type: 'string', description: 'Only lines with this three-digit HTTP status, e.g. "404".' },
        path_prefix: { type: 'string', description: 'Only lines whose path starts with this.' },
        cursor: { type: 'string', description: 'next_cursor from the previous page.' },
        limit: { type: 'number', description: 'Rows per page, 1 to 1000 (default 200).' },
      },
      required: ['source_id', 'from', 'to'],
      additionalProperties: false,
    },
  },
  {
    name: 'lsp_monitor_alert_explain',
    description:
      'Explain one alert: returns the alert and the stored log lines around it (from 15 minutes before it was first seen to 15 minutes after it was last seen, at most 500). Pass the full alert id or its first 8+ characters (shown as "Alert id:" in the alert message). address_scoped says whether the lines are only the alert\'s address, or the whole source. The pull is recorded. Read only. Operator only.',
    inputSchema: {
      type: 'object',
      properties: {
        source_id: SOURCE_PROP,
        alert_ref: { type: 'string', description: 'The alert id, or its first 8 or more characters.' },
        tenant: TENANT_PROP,
      },
      required: ['source_id', 'alert_ref'],
      additionalProperties: false,
    },
  },
];

export const handlers: Record<string, ToolHandler> = {
  lsp_monitor_sources: async (args) => {
    const a = argsOf(args, ['tenant']);
    return okText(await monitorGet(withQuery('/v1/sources', { tenant: uuid(a, 'tenant') })));
  },

  lsp_monitor_alerts: async (args) => {
    const a = argsOf(args, ['source_id', 'tenant', 'day', 'rule', 'address', 'level', 'delivery', 'from', 'to', 'limit']);
    const id = uuid(a, 'source_id', true)!;
    const day = str(a, 'day');
    if (day !== undefined && !DAY.test(day)) throw new Error('day must be YYYY-MM-DD');
    const q = {
      tenant: uuid(a, 'tenant'),
      day,
      rule: str(a, 'rule'),
      address: str(a, 'address'),
      level: str(a, 'level'),
      delivery: str(a, 'delivery'),
      from: time(a, 'from'),
      to: time(a, 'to'),
      limit: int(a, 'limit', 1000),
    };
    return okText(await monitorGet(withQuery(sourcePath(id, '/alerts'), q)));
  },

  lsp_monitor_alerts_summary: async (args) => {
    const a = argsOf(args, ['source_id', 'tenant', 'from', 'to']);
    const id = uuid(a, 'source_id', true)!;
    const q = { tenant: uuid(a, 'tenant'), from: time(a, 'from'), to: time(a, 'to') };
    return okText(await monitorGet(withQuery(sourcePath(id, '/alerts/summary'), q)));
  },

  lsp_monitor_lines: async (args) => {
    const a = argsOf(args, ['source_id', 'from', 'to', 'tenant', 'service', 'address', 'status', 'path_prefix', 'cursor', 'limit']);
    const id = uuid(a, 'source_id', true)!;
    const from = time(a, 'from', true)!;
    const to = time(a, 'to', true)!;
    const span = timeMs(to)! - timeMs(from)!;
    if (span <= 0 || span > MAX_WINDOW_MS) throw new Error('from must be before to, and at most 24 hours apart');
    const status = typeof a.status === 'number' ? String(a.status) : str(a, 'status');
    if (status !== undefined && !/^\d{3}$/.test(status)) throw new Error('status must be a three-digit HTTP status, e.g. "404"');
    const q = {
      from,
      to,
      tenant: uuid(a, 'tenant'),
      service: str(a, 'service'),
      address: str(a, 'address'),
      status,
      path: str(a, 'path_prefix'),
      limit: int(a, 'limit', 1000),
      cursor: str(a, 'cursor'),
    };
    return okText(await monitorGet(withQuery(sourcePath(id, '/lines'), q)));
  },

  lsp_monitor_alert_explain: async (args) => {
    const a = argsOf(args, ['source_id', 'alert_ref', 'tenant']);
    const id = uuid(a, 'source_id', true)!;
    const ref = str(a, 'alert_ref', true)!.trim();
    if (!ALERT_REF.test(ref)) throw new Error('alert_ref must be the alert id or its first 8 or more characters');
    const r = (await monitorGet(
      withQuery(sourcePath(id, `/alerts/${encodeURIComponent(ref)}/context`), { tenant: uuid(a, 'tenant') }),
    )) as Record<string, unknown> | null;
    return okText({ ...(r ?? {}), address_scoped: !!(r && r.filter) });
  },
};
