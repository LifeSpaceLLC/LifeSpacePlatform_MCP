// -- ClaudeCode 2026-11-28 (security, order D3): the sign-in and per-registration pages name a
// tenant and the account a link is for. No browser or proxy may keep a copy, so they are
// sent with Cache-Control: no-store. /authorize already gets it from the MCP SDK's handler.
import type { NextFunction, Request, Response } from 'express';

/** Whole path segments only: '/authorize' and '/authorize/…', never '/authorizex'. */
export const NO_STORE_PREFIXES = ['/start/r', '/oauth', '/authorize'];

export function isNoStorePath(path: string): boolean {
  return NO_STORE_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`));
}

export function noStorePages(req: Request, res: Response, next: NextFunction): void {
  if (isNoStorePath(req.path)) res.set('Cache-Control', 'no-store');
  next();
}
