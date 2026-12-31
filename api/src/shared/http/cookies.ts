import type { Request, Response } from 'express';

export const REFRESH_TOKEN_COOKIE = 'fincheck_refresh_token';
export const REFRESH_COOKIE_PATH = '/auth';

export function isSecureCookieRequest(req: Pick<Request, 'secure'>): boolean {
  return Boolean(req.secure) || process.env.NODE_ENV === 'production';
}

export function readCookie(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (key === name) {
      const value = pair.slice(eqIndex + 1).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

export function setCookieHeader(res: Response, cookieName: string, serialized: string): void {
  const existing = res.getHeader('Set-Cookie');
  const existingList: string[] = Array.isArray(existing)
    ? existing.map(item => String(item))
    : typeof existing === 'string'
      ? [existing]
      : [];
  const prefix = `${cookieName}=`;
  const filtered = existingList.filter(entry => !entry.startsWith(prefix));
  filtered.push(serialized);
  res.setHeader('Set-Cookie', filtered);
}

export function setRefreshTokenCookie(
  res: Response,
  rawToken: string,
  maxAgeSeconds: number,
  secure: boolean,
): void {
  const parts = [
    `${REFRESH_TOKEN_COOKIE}=${rawToken}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
  }
  setCookieHeader(res, REFRESH_TOKEN_COOKIE, parts.join('; '));
}

export function clearRefreshTokenCookie(res: Response, secure: boolean): void {
  const parts = [
    `${REFRESH_TOKEN_COOKIE}=`,
    'Max-Age=0',
    `Path=${REFRESH_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (secure) {
    parts.push('Secure');
  }
  setCookieHeader(res, REFRESH_TOKEN_COOKIE, parts.join('; '));
}
