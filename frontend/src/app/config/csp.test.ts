import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildFrontendCsp } from '../../../csp';

describe('buildFrontendCsp', () => {
  it('enforces strict script-src self in production HTTP header with frame-ancestors none', () => {
    const csp = buildFrontendCsp({
      isDev: false,
      apiUrl: 'https://api.fincheck.example/v1',
      forMeta: false,
    });

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' https://api.fincheck.example");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
  });

  it('omits frame-ancestors in meta CSP while preserving strict script-src', () => {
    const csp = buildFrontendCsp({
      isDev: false,
      apiUrl: 'http://127.0.0.1:5055',
      forMeta: true,
    });

    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'self' http://127.0.0.1:5055");
    expect(csp).not.toContain('frame-ancestors');
  });

  it('allows React Refresh inline script and websocket HMR only in dev', () => {
    const csp = buildFrontendCsp({
      isDev: true,
      apiUrl: 'http://localhost:5000',
      forMeta: false,
    });

    expect(csp).toContain("script-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self' http://localhost:5000 ws: wss:");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('keeps frontend/index.html free of inline script tags and loads /theme-init.js', () => {
    const indexHtml = readFileSync(path.resolve(__dirname, '../../../index.html'), 'utf8');
    expect(indexHtml).toContain('<script src="/theme-init.js"></script>');
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
  });
});
