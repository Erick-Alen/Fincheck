import { expect, Page, test } from '@playwright/test';
import * as fs from 'node:fs/promises';

const API_URL = 'http://127.0.0.1:5055';
const REVIEW_PAUSE_MS = process.env.PLAYWRIGHT_SLOW_MO === '0' ? 0 : 700;

async function pauseForReview(page: Page, ms = REVIEW_PAUSE_MS) {
  if (ms > 0) {
    await page.waitForTimeout(ms);
  }
}

async function interceptExternalOAuth(
  page: Page,
  provider: 'google' | 'microsoft',
  code: string,
) {
  const pattern =
    provider === 'google'
      ? 'https://accounts.google.com/**'
      : 'https://login.microsoftonline.com/**';

  await page.route(pattern, async route => {
    const authUrl = new URL(route.request().url());
    const state = authUrl.searchParams.get('state') ?? '';
    const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
    const callbackUrl = new URL(redirectUri);
    callbackUrl.searchParams.set('code', code);
    callbackUrl.searchParams.set('state', state);
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<script>window.location.replace(${JSON.stringify(callbackUrl.toString())});</script>`,
    });
  });
}

async function fetchLastCode(email: string): Promise<string> {
  const res = await fetch(`${API_URL}/__e2e/last-code?email=${encodeURIComponent(email)}`);
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { code: string };
  return body.code;
}

test.describe('Auth, OAuth Linking, Account Deletion & Hardening E2E (T1-T18)', () => {
  test.beforeEach(async ({ request }) => {
    const res = await request.post(`${API_URL}/__e2e/reset`);
    expect(res.ok()).toBe(true);
  });

  test('T1-T5: social login (Google & Microsoft), no auto-link guidance + explicit link, email OTP, and RBAC', async ({
    page,
    request,
  }) => {
    await page.goto('/login');

    // T1: providers visible
    await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue with Microsoft' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with email code' })).toBeVisible();

    // T2: first Google login creates OAuth-only user
    await interceptExternalOAuth(page, 'google', 'google-primary');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('Erick Google')).toBeVisible({ timeout: 15_000 });
    await pauseForReview(page);
    await page.unroute('https://accounts.google.com/**');

    // Sign out
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Sign out').click();
    await expect(page).toHaveURL(/\/login$/);

    // T3': Microsoft login does NOT auto-link to existing @live.com email account (409 guidance -> OTP login -> explicit connect -> Microsoft login)
    const signupRes = await request.post(`${API_URL}/auth/signup`, {
      data: { name: 'Erick Live', email: 'erick.alen@live.com', password: 'Password@123' },
    });
    expect(signupRes.ok()).toBe(true);

    await interceptExternalOAuth(page, 'microsoft', 'ms-primary');
    await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
    await expect(page.getByText('Sign-in failed')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('alert')).toContainText(/already exists/i);
    await expect(page.getByRole('alert')).toContainText(/Connected accounts/i);
    await pauseForReview(page);
    await page.getByRole('link', { name: 'Back to sign in' }).click();
    await expect(page).toHaveURL(/\/login$/);

    // T4: Passwordless Email OTP sign-in
    await page.getByRole('button', { name: 'Sign in with email code' }).click();
    await page.getByLabel(/^email$/i).fill('erick.alen@live.com');
    await page.getByRole('button', { name: 'Send sign-in code' }).click();
    await expect(page.getByRole('textbox', { name: '6-digit sign-in code' })).toBeVisible();
    const otpCode = await fetchLastCode('erick.alen@live.com');
    await page.getByRole('textbox', { name: '6-digit sign-in code' }).fill(otpCode);
    const [otpVerifyResponse] = await Promise.all([
      page.waitForResponse(
        res => res.url().endsWith('/auth/otp/verify') && res.request().method() === 'POST',
      ),
      page.getByRole('button', { name: 'Verify code' }).click(),
    ]);
    expect(otpVerifyResponse.ok()).toBe(true);
    const { accessToken: otpToken } = (await otpVerifyResponse.json()) as { accessToken: string };
    await expect(page.getByText('Erick Live')).toBeVisible({ timeout: 15_000 });
    await pauseForReview(page);

    // T5: Access token never stored in Web Storage; RBAC rejects standard USER on admin endpoint
    const storageState = await page.evaluate(() => ({
      localAccessToken: localStorage.getItem('accessToken'),
      sessionLength: sessionStorage.length,
    }));
    expect(storageState.localAccessToken).toBeNull();
    expect(storageState.sessionLength).toBe(0);
    expect(otpToken).toBeTruthy();
    const adminRes = await request.get(`${API_URL}/users/admin/summary`, {
      headers: { Authorization: `Bearer ${otpToken}` },
    });
    expect(adminRes.status()).toBe(403);

    // Explicitly connect Microsoft from Connected accounts
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await Promise.all([
      page.waitForURL(/\/oauth\/callback\/microsoft\/link/),
      page.getByRole('button', { name: 'Connect Microsoft' }).click(),
    ]);
    await expect(page).toHaveURL(/\/$/, { timeout: 15_000 });
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByText('Erick Live')).toBeVisible({ timeout: 15_000 });

    // Sign out, then Continue with Microsoft signs into Erick Live via the explicit link
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Sign out').click();
    await expect(page).toHaveURL(/\/login$/);

    await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
    await expect(page.getByText('Erick Live')).toBeVisible({ timeout: 15_000 });
    await pauseForReview(page);
    await page.unroute('https://login.microsoftonline.com/**');
  });

  test('T6-T11: anti-lockout, initial password, 409 conflict, cross-email link, and unlink', async ({ page, request }) => {
    // Seed a second user owning ms-primary via explicit linking (no silent auto-link)
    const seedRes = await request.post(`${API_URL}/auth/signup`, {
      data: { name: 'Other Live', email: 'erick.alen@live.com', password: 'Password@123' },
    });
    expect(seedRes.ok()).toBe(true);
    const seedVerifyCode = await fetchLastCode('erick.alen@live.com');
    const verifyRes = await request.post(`${API_URL}/auth/verify-email`, {
      data: { email: 'erick.alen@live.com', code: seedVerifyCode, password: 'Password@123' },
    });
    expect(verifyRes.ok()).toBe(true);

    await page.goto('/login');
    await page.getByLabel(/^email$/i).fill('erick.alen@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Other Live')).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await interceptExternalOAuth(page, 'microsoft', 'ms-primary');
    await Promise.all([
      page.waitForURL(/\/oauth\/callback\/microsoft\/link/),
      page.getByRole('button', { name: 'Connect Microsoft' }).click(),
    ]);
    await expect(page).toHaveURL(/\/$/, { timeout: 15_000 });
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByText('Other Live')).toBeVisible({ timeout: 15_000 });
    await page.unroute('https://login.microsoftonline.com/**');

    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Sign out').click();

    // Sign in as OAuth-only Google user (erick.google@gmail.com)
    await interceptExternalOAuth(page, 'google', 'google-primary');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('Erick Google')).toBeVisible({ timeout: 15_000 });
    await pauseForReview(page);
    await page.unroute('https://accounts.google.com/**');

    // T6: anti-lockout keeps Disconnect Google disabled while password === null
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await expect(page.getByRole('button', { name: 'Disconnect Google' })).toBeDisabled();
    await pauseForReview(page);

    // T7: set initial password -> Disconnect becomes enabled & email/password login works
    await page.getByLabel(/^new password/i).fill('InitialPass@123');
    await page.getByRole('button', { name: 'Set password' }).click();
    await expect(page.getByRole('button', { name: 'Disconnect Google' })).toBeEnabled();
    await pauseForReview(page);

    // T8: conflict 409 when linking ms-primary already owned by Other Live
    await interceptExternalOAuth(page, 'microsoft', 'ms-primary');
    await page.getByRole('button', { name: 'Connect Microsoft' }).click();
    await expect(page.getByText('Account linking failed')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('alert')).toContainText('already linked to another Fincheck user');
    await pauseForReview(page);
    await page.unroute('https://login.microsoftonline.com/**');
    await page.getByRole('link', { name: 'Back to dashboard' }).click();
    await expect(page.getByText('Erick Google')).toBeVisible();

    // T9: link a free Microsoft account (erick.ms2@live.com) across different emails
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await interceptExternalOAuth(page, 'microsoft', 'ms-secondary');
    await Promise.all([
      page.waitForURL(/\/oauth\/callback\/microsoft\/link/),
      page.getByRole('button', { name: 'Connect Microsoft' }).click(),
    ]);
    await expect(page).toHaveURL(/\/$/, { timeout: 15_000 });
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.getByText('Erick Google')).toBeVisible({ timeout: 15_000 });
    await page.unroute('https://login.microsoftonline.com/**');

    // T10: signing in with the linked Microsoft account enters the same Erick Google profile
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Sign out').click();
    await interceptExternalOAuth(page, 'microsoft', 'ms-secondary');
    await page.getByRole('button', { name: 'Continue with Microsoft' }).click();
    await expect(page.getByText('Erick Google')).toBeVisible({ timeout: 15_000 });
    await page.unroute('https://login.microsoftonline.com/**');

    // T11: disconnect Google cleanly now that password + Microsoft remain
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Connected accounts').click();
    await pauseForReview(page);
    await page.getByRole('button', { name: 'Disconnect Google' }).click();
    await expect(page.getByRole('button', { name: 'Connect Google' })).toBeVisible();
    await pauseForReview(page);
  });

  test('T12-T15: data export, account deletion, sign-in block, and reactivation', async ({ page, request }) => {
    await request.post(`${API_URL}/auth/signup`, {
      data: { name: 'Delete Tester', email: 'delete.e2e@live.com', password: 'Password@123' },
    });
    const verifyCode = await fetchLastCode('delete.e2e@live.com');
    const verifyRes = await request.post(`${API_URL}/auth/verify-email`, {
      data: { email: 'delete.e2e@live.com', code: verifyCode, password: 'Password@123' },
    });
    expect(verifyRes.ok()).toBe(true);

    await page.goto('/login');
    await page.getByLabel(/^email$/i).fill('delete.e2e@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Delete Tester')).toBeVisible({ timeout: 15_000 });

    // T12: export JSON
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Delete account').click();
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export my data' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('fincheck-export.json');
    const downloadPath = await download.path();
    const exported = JSON.parse(await fs.readFile(downloadPath!, 'utf8')) as { user: { email: string } };
    expect(exported.user.email).toBe('delete.e2e@live.com');

    // T13: request code + confirm deletion -> immediate sign out
    await page.getByRole('button', { name: 'Send verification code' }).click();
    await expect(page.getByLabel(/6-digit code/i)).toBeVisible();
    const deleteCode = await fetchLastCode('delete.e2e@live.com');
    await page.getByLabel(/6-digit code/i).fill(deleteCode);
    await page.getByLabel(/type delete to confirm/i).fill('DELETE');
    await page.getByRole('button', { name: /delete my account/i }).click();
    await expect(page).toHaveURL(/\/login$/);

    // T14: signing in during 30-day grace period enters read-only mode with export banner
    await page.getByLabel(/^email$/i).fill('delete.e2e@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Delete Tester')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/read-only mode/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Export my data' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reactivate account' })).toHaveCount(0);
    await pauseForReview(page);

    // T15: reactivate via email OTP code
    await request.post(`${API_URL}/auth/otp/request`, {
      data: { email: 'delete.e2e@live.com' },
    });
    const reactivateCode = await fetchLastCode('delete.e2e@live.com');
    const reactivateRes = await request.post(`${API_URL}/auth/reactivate`, {
      data: { email: 'delete.e2e@live.com', code: reactivateCode },
    });
    expect(reactivateRes.ok()).toBe(true);
    await page.reload();
    await expect(page.getByText(/read-only mode/i)).toBeHidden({ timeout: 15_000 });
    await pauseForReview(page);
  });

  test('T16: rejects cross-context OAuth callback URL (login CSRF protection)', async ({ browser }) => {
    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    try {
      const pageA = await contextA.newPage();
      let capturedCallbackUrl = '';

      await pageA.route('https://accounts.google.com/**', async route => {
        const authUrl = new URL(route.request().url());
        const state = authUrl.searchParams.get('state') ?? '';
        const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
        const callbackUrl = new URL(redirectUri);
        callbackUrl.searchParams.set('code', 'google-primary');
        callbackUrl.searchParams.set('state', state);
        capturedCallbackUrl = callbackUrl.toString();
        await route.fulfill({
          status: 200,
          contentType: 'text/html',
          body: '<html><body>Captured OAuth redirect</body></html>',
        });
      });

      await pageA.goto('/login');
      await pageA.getByRole('button', { name: 'Continue with Google' }).click();
      await expect.poll(() => capturedCallbackUrl).toContain('/oauth/callback/google?code=google-primary&state=');

      const pageB = await contextB.newPage();
      await pageB.goto(capturedCallbackUrl);
      await expect(pageB.getByText('Sign-in failed')).toBeVisible({ timeout: 15_000 });
      await expect(pageB.getByRole('alert')).toContainText('Invalid or expired OAuth state.');
      const tokenInB = await pageB.evaluate(() => localStorage.getItem('accessToken'));
      expect(tokenInB).toBeNull();
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test('T17: reload persistence via HttpOnly refresh cookie & server-side signout revocation', async ({
    page,
    request,
  }) => {
    const signupRes = await request.post(`${API_URL}/auth/signup`, {
      headers: { 'X-Forwarded-For': '198.51.200.17' },
      data: { name: 'Reload Tester', email: 'reload.e2e@live.com', password: 'Password@123' },
    });
    expect(signupRes.ok()).toBe(true);
    const verifyCode = await fetchLastCode('reload.e2e@live.com');
    const verifyRes = await request.post(`${API_URL}/auth/verify-email`, {
      data: { email: 'reload.e2e@live.com', code: verifyCode, password: 'Password@123' },
    });
    expect(verifyRes.ok()).toBe(true);

    await page.goto('/login');
    await page.getByLabel(/^email$/i).fill('reload.e2e@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Reload Tester')).toBeVisible({ timeout: 15_000 });

    const cookiesBeforeReload = await page.context().cookies(`${API_URL}/auth`);
    const refreshCookie = cookiesBeforeReload.find(c => c.name === 'fincheck_refresh_token');
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie!.httpOnly).toBe(true);
    expect(refreshCookie!.sameSite).toBe('Lax');
    expect(refreshCookie!.path).toBe('/auth');
    expect(await page.evaluate(() => localStorage.getItem('accessToken'))).toBeNull();

    // Reload stays signed in via silent POST /auth/refresh
    await page.reload();
    await expect(page.getByText('Reload Tester')).toBeVisible({ timeout: 15_000 });
    expect(await page.evaluate(() => localStorage.getItem('accessToken'))).toBeNull();

    const cookiesAfterReload = await page.context().cookies(`${API_URL}/auth`);
    const rotatedCookie = cookiesAfterReload.find(c => c.name === 'fincheck_refresh_token');
    expect(rotatedCookie).toBeDefined();
    expect(rotatedCookie!.value).not.toBe(refreshCookie!.value);
    const preSignoutValue = rotatedCookie!.value;

    // Sign out revokes family on server and clears cookie
    await page.getByRole('button', { name: 'Account menu' }).click();
    await page.getByText('Sign out').click();
    await expect(page).toHaveURL(/\/login$/);

    await page.reload();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // Replaying the captured pre-signout cookie directly fails with 401
    const replayRes = await request.post(`${API_URL}/auth/refresh`, {
      headers: {
        'X-Fincheck-CSRF': '1',
        Cookie: `fincheck_refresh_token=${preSignoutValue}`,
      },
    });
    expect(replayRes.status()).toBe(401);
  });

  test('T18: refresh token reuse detection revokes family and evicts active browser session', async ({
    page,
    request,
  }) => {
    const signupRes = await request.post(`${API_URL}/auth/signup`, {
      headers: { 'X-Forwarded-For': '198.51.200.18' },
      data: { name: 'Reuse Tester', email: 'reuse.e2e@live.com', password: 'Password@123' },
    });
    expect(signupRes.ok()).toBe(true);
    const verifyCode = await fetchLastCode('reuse.e2e@live.com');
    const verifyRes = await request.post(`${API_URL}/auth/verify-email`, {
      data: { email: 'reuse.e2e@live.com', code: verifyCode, password: 'Password@123' },
    });
    expect(verifyRes.ok()).toBe(true);

    await page.goto('/login');
    await page.getByLabel(/^email$/i).fill('reuse.e2e@live.com');
    await page.getByLabel(/^password$/i).fill('Password@123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByText('Reuse Tester')).toBeVisible({ timeout: 15_000 });

    // Capture T1 before reload rotates it to T2
    const cookiesT1 = await page.context().cookies(`${API_URL}/auth`);
    const t1 = cookiesT1.find(c => c.name === 'fincheck_refresh_token')?.value;
    expect(t1).toBeTruthy();

    // Reload rotates T1 -> T2 in the legitimate browser
    await page.reload();
    await expect(page.getByText('Reuse Tester')).toBeVisible({ timeout: 15_000 });

    // Attacker replays stale T1 -> 401 + family revoked + tokenVersion bumped
    const replayRes = await request.post(`${API_URL}/auth/refresh`, {
      headers: {
        'X-Fincheck-CSRF': '1',
        Cookie: `fincheck_refresh_token=${t1}`,
      },
    });
    expect(replayRes.status()).toBe(401);

    // Next focus triggers GET /users/me -> 401 -> failed refresh -> evicted to /login
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();

    // Reload stays on /login
    await page.reload();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });
});
