import type { Request } from 'express';

export interface AuditRequestContext {
  clientIp?: string;
  userAgent?: string;
}

export function extractClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
  return first?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
}

export function extractAuditContext(req: Request): AuditRequestContext {
  const rawUa = req.headers['user-agent'];
  const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;
  return {
    clientIp: extractClientIp(req),
    userAgent,
  };
}
