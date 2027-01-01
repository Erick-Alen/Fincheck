import { expect, test } from '@playwright/test';

const API_URL = 'http://127.0.0.1:5055';

const SYNTHETIC_CSV = [
  'date,description,amount',
  '2026-12-01,Mercado Central,-42.50',
  '2026-12-02,Cafe Extra,-15.00',
  '2026-12-03,Skip Me,-10.00',
].join('\n');

const SYNTHETIC_OFX = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'SECURITY:NONE',
  'ENCODING:UTF-8',
  '',
  '<OFX>',
  '<BANKMSGSRSV1>',
  '<STMTTRNRS>',
  '<STMTRS>',
  '<CURDEF>BRL',
  '<BANKACCTFROM><BANKID>001<ACCTID>999<ACCTTYPE>CHECKING</BANKACCTFROM>',
  '<BANKTRANLIST>',
  '<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261205<TRNAMT>1200.00<FITID>MOB-1<NAME>Salário Dezembro</STMTTRN>',
  '</BANKTRANLIST>',
  '</STMTRS>',
  '</STMTTRNRS>',
  '</BANKMSGSRSV1>',
  '</OFX>',
].join('\n');

test.describe('Statement Import E2E', () => {
  test.beforeEach(async ({ request }) => {
    const res = await request.post(`${API_URL}/__e2e/reset`);
    expect(res.ok()).toBe(true);
  });

  test('review and reimport', async ({ page }) => {
    // 1. Sign in via mocked Google OAuth (avoids sharing the 127.0.0.1 signup/OTP rate-limit bucket with auth-lifecycle E2E)
    await page.route('https://accounts.google.com/**', async route => {
      const authUrl = new URL(route.request().url());
      const state = authUrl.searchParams.get('state') ?? '';
      const redirectUri = authUrl.searchParams.get('redirect_uri') ?? '';
      const callbackUrl = new URL(redirectUri);
      callbackUrl.searchParams.set('code', 'google-primary');
      callbackUrl.searchParams.set('state', state);
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<script>window.location.replace(${JSON.stringify(callbackUrl.toString())});</script>`,
      });
    });

    await page.goto('/login');
    await page.getByRole('button', { name: 'Continue with Google' }).click();
    await expect(page.getByText('Erick Google')).toBeVisible({ timeout: 15_000 });
    await page.unroute('https://accounts.google.com/**');

    // 2. Create a Checking bank account via Fab
    await page.getByRole('button', { name: 'Create a transaction or account' }).click();
    await page.getByRole('menuitem', { name: 'New Account' }).click();
    await page.getByLabel('Starting balance').fill('1000');
    await page.getByLabel('Account name').fill('Main Checking');
    await page.getByRole('button', { name: 'Color' }).click();
    await page.getByRole('menuitem').first().click();
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('Main Checking')).toBeVisible({ timeout: 10_000 });

    // 3. Open Import statement from Fab and upload synthetic CSV
    const fabTrigger = page.getByRole('button', { name: 'Create a transaction or account' });
    await fabTrigger.click();
    await page.getByRole('menuitem', { name: 'Import statement' }).click();
    await expect(page.getByRole('heading', { name: 'Import statement' })).toBeVisible();

    await page.getByLabel('Statement file').setInputFiles({
      name: 'december.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(SYNTHETIC_CSV, 'utf8'),
    });
    await page.getByRole('button', { name: /Upload statement/i }).click();

    await expect(page.getByText('Status: Ready for review')).toBeVisible({ timeout: 15_000 });

    // Edit row 2 category, skip row 3, confirm & import
    await Promise.all([
      page.waitForResponse(
        res => res.url().includes('/imports/statements/') && res.request().method() === 'PATCH',
      ),
      page.getByLabel('Row 2 category').selectOption({ label: 'Food' }),
    ]);
    await Promise.all([
      page.waitForResponse(
        res => res.url().includes('/imports/statements/') && res.request().method() === 'PATCH',
      ),
      page.getByLabel('Row 3 skip').check(),
    ]);
    await page.getByRole('button', { name: /Confirm & Import/i }).click();

    await expect(
      page.getByText(/Import complete: 2 imported · 0 duplicates · 1 skipped/i),
    ).toBeVisible();

    // 4. Re-upload the same CSV -> 0 imported, 2 duplicates
    await page.getByRole('button', { name: /Back to imports/i }).click();
    await page.getByLabel('Statement file').setInputFiles({
      name: 'december.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(SYNTHETIC_CSV, 'utf8'),
    });
    await page.getByRole('button', { name: /Upload statement/i }).click();
    await expect(page.getByText('Status: Ready for review')).toBeVisible({ timeout: 15_000 });
    await Promise.all([
      page.waitForResponse(
        res => res.url().includes('/imports/statements/') && res.request().method() === 'PATCH',
      ),
      page.getByLabel('Row 3 skip').check(),
    ]);
    await page.getByRole('button', { name: /Confirm & Import/i }).click();
    await expect(
      page.getByText(/Import complete: 0 imported · 2 duplicates · 1 skipped/i),
    ).toBeVisible();

    // Close dialog and verify keyboard focus returns to Fab trigger
    await page.getByRole('button', { name: 'Close import dialog' }).click();
    await expect(fabTrigger).toBeFocused();

    // 5. Repeat OFX review at mobile width
    await page.setViewportSize({ width: 390, height: 844 });
    await fabTrigger.click();
    await page.getByRole('menuitem', { name: 'Import statement' }).click();
    await page.getByLabel('Statement file').setInputFiles({
      name: 'mobile.ofx',
      mimeType: 'application/x-ofx',
      buffer: Buffer.from(SYNTHETIC_OFX, 'utf8'),
    });
    await page.getByRole('button', { name: /Upload statement/i }).click();
    await expect(page.getByText('Status: Ready for review')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /Confirm & Import/i }).click();
    await expect(
      page.getByText(/Import complete: 1 imported · 0 duplicates · 0 skipped/i),
    ).toBeVisible();
  });
});
