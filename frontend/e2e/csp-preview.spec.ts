import { expect, test } from '@playwright/test';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API_URL = 'http://127.0.0.1:5055';
const PREVIEW_PORT = 4174;
const PREVIEW_URL = `http://127.0.0.1:${PREVIEW_PORT}`;
const FRONTEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function waitForHttp(url: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry until server is listening
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function fetchLastCode(email: string): Promise<string> {
  const res = await fetch(`${API_URL}/__e2e/last-code?email=${encodeURIComponent(email)}`);
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { code: string };
  return body.code;
}

test.describe('Production CSP & external /theme-init.js verification (C19)', () => {
  let previewProc: ChildProcess | undefined;

  test.beforeAll(async () => {
    const buildEnv = { ...process.env, VITE_API_URL: API_URL };
    execFileSync('npx', ['vite', 'build'], {
      cwd: FRONTEND_DIR,
      env: buildEnv,
      stdio: 'pipe',
    });

    previewProc = spawn(
      'npx',
      ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PREVIEW_PORT), '--strictPort'],
      {
        cwd: FRONTEND_DIR,
        env: buildEnv,
        stdio: 'pipe',
      },
    );
    await waitForHttp(`${PREVIEW_URL}/`);
  });

  test.afterAll(async () => {
    if (previewProc && !previewProc.killed) {
      previewProc.kill('SIGTERM');
    }
  });

  test('enforces production CSP with zero violations across SPA flows, theme-init, and API /docs', async ({
    page,
    request,
  }) => {
    const resetRes = await request.post(`${API_URL}/__e2e/reset`);
    expect(resetRes.ok()).toBe(true);

    // Seed verified user
    const signupRes = await request.post(`${API_URL}/auth/signup`, {
      headers: { 'X-Forwarded-For': '198.51.200.19' },
      data: { name: 'CSP Tester', email: 'csp.e2e@live.com', password: 'Password@123' },
    });
    expect(signupRes.ok()).toBe(true);
    const code = await fetchLastCode('csp.e2e@live.com');
    const verifyRes = await request.post(`${API_URL}/auth/verify-email`, {
      data: { email: 'csp.e2e@live.com', code, password: 'Password@123' },
    });
    expect(verifyRes.ok()).toBe(true);

    // Assert HTTP CSP header on preview root & /theme-init.js 200
    const rootRes = await request.get(`${PREVIEW_URL}/`);
    expect(rootRes.status()).toBe(200);
    const cspHeader = rootRes.headers()['content-security-policy'] ?? '';
    expect(cspHeader).toContain("script-src 'self'");
    expect(cspHeader).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(cspHeader).toContain("frame-ancestors 'none'");

    const themeScriptRes = await request.get(`${PREVIEW_URL}/theme-init.js`);
    expect(themeScriptRes.status()).toBe(200);

    // Collect runtime CSP violations across all navigations
    const violations: Array<{ directive: string; blockedURI: string }> = [];
    await page.exposeFunction('__recordCspViolation', (directive: string, blockedURI: string) => {
      violations.push({ directive, blockedURI });
    });
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', event => {
        const record = (window as unknown as { __recordCspViolation?: (d: string, u: string) => void })
          .__recordCspViolation;
        record?.(event.violatedDirective, event.blockedURI);
      });
    });

    const cspConsoleErrors: string[] = [];
    page.on('console', msg => {
      if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
        cspConsoleErrors.push(msg.text());
      }
    });

    // Verify /theme-init.js applies dark class from localStorage['fincheck:theme'] = 'dark' before render
    await page.goto(`${PREVIEW_URL}/login`);
    await page.evaluate(() => localStorage.setItem('fincheck:theme', 'dark'));
    await page.reload();
    const isDark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
    expect(isDark).toBe(true);

    // Sign in -> Dashboard -> Connected accounts modal
    await page.getByLabel(/^email$/i).fill('csp.e2e@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('CSP Tester')).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');

    // Visit API Swagger /docs under its Swagger-scoped CSP
    const docsNavRes = await page.goto(`${API_URL}/docs/`);
    expect(docsNavRes?.status()).toBe(200);
    await page.waitForLoadState('networkidle');

    expect(violations).toEqual([]);
    expect(cspConsoleErrors).toEqual([]);
  });
});
