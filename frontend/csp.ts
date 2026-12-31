export interface FrontendCspOptions {
  isDev: boolean;
  apiUrl?: string;
  forMeta: boolean;
}

function parseOrigin(url?: string): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function buildFrontendCsp({ isDev, apiUrl, forMeta }: FrontendCspOptions): string {
  const apiOrigin = parseOrigin(apiUrl);
  const scriptSrc = isDev ? ["'self'", "'unsafe-inline'"] : ["'self'"];
  const connectSrc = ["'self'"];
  if (apiOrigin) {
    connectSrc.push(apiOrigin);
  }
  if (isDev) {
    connectSrc.push('ws:', 'wss:');
  }

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(' ')}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    `connect-src ${connectSrc.join(' ')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];

  if (!forMeta) {
    directives.push("frame-ancestors 'none'");
  }

  return directives.join('; ');
}
