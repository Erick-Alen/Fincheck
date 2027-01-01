import { expect, test } from '@playwright/test';

const API_URL = `http://127.0.0.1:${process.env.E2E_API_PORT || 5055}`;

for (const viewport of [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
]) {
  test.describe(`Copilot E2E (${viewport.name})`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test.beforeEach(async ({ request }) => {
      const res = await request.post(`${API_URL}/__e2e/reset`);
      expect(res.ok()).toBe(true);
    });

    test(`Copilot journey (${viewport.name})`, async ({ page }) => {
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
      const fabTrigger = page.getByRole('button', { name: 'Create a transaction or account' });
      await expect(fabTrigger).toBeVisible({ timeout: 15_000 });
      await page.unroute('https://accounts.google.com/**');

      // Create an account
      await fabTrigger.click();
      await page.getByRole('menuitem', { name: 'New Account' }).click();
      await page.getByLabel('Starting balance').fill('1000');
      await page.getByLabel('Account name').fill('Main Checking');
      await page.getByRole('button', { name: 'Color' }).click();
      await page.getByRole('menuitem').first().click();
      await page.getByRole('button', { name: 'Create account' }).click();
      await expect(page.getByText('Main Checking')).toBeVisible({ timeout: 10_000 });

      // Keyboard-open Fincheck chat from FAB
      await fabTrigger.focus();
      await page.keyboard.press('Enter');
      const chatMenuItem = page.getByRole('menuitem', { name: 'Fincheck chat' });
      await expect(chatMenuItem).toBeVisible();
      await chatMenuItem.click();

      const dialog = page.getByRole('dialog', { name: 'Fincheck chat' });
      await expect(dialog).toBeVisible();

      // Verify no horizontal overflow on the viewport
      const hasOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      );
      expect(hasOverflow).toBe(false);

      // Send a grounded expense request and confirm it
      await dialog
        .getByLabel('Describe your request')
        .fill('Gastei R$ 30 no Almoço hoje na Main Checking categoria Food');
      await dialog.getByRole('button', { name: 'Send' }).click();

      await expect(dialog.getByText('Review the expense before confirming.')).toBeVisible({
        timeout: 10_000,
      });
      await dialog.getByRole('button', { name: 'Confirm' }).click();
      await expect(dialog.getByText('Expense recorded.')).toBeVisible({ timeout: 10_000 });

      // Close chat and assert focus return to FAB trigger
      await dialog.getByRole('button', { name: 'Close chat' }).click();
      await expect(dialog).toBeHidden();
      await expect(fabTrigger).toBeFocused();

      // Reload page, open History, resume session, and clear with confirmation
      await page.reload();
      await expect(page.getByText('Main Checking')).toBeVisible({ timeout: 15_000 });

      await fabTrigger.click();
      await page.getByRole('menuitem', { name: 'Fincheck chat' }).click();
      await expect(dialog).toBeVisible();

      // Proactive insight card (top unbudgeted category Food R$ 30,00) appears automatically
      await expect(dialog.getByText(/Top unbudgeted category/i)).toBeVisible({ timeout: 10_000 });

      await dialog.getByRole('button', { name: 'History' }).click();
      await expect(dialog.getByText(/Conversation · 1 turn/)).toBeVisible({ timeout: 10_000 });
      await dialog.getByText(/Conversation · 1 turn/).click();
      await expect(dialog.getByText(/Preview confirmed/)).toBeVisible({ timeout: 10_000 });

      // Clear session
      await dialog.getByRole('button', { name: 'History' }).click();
      await dialog.getByRole('button', { name: 'Clear' }).click();
      await expect(dialog.getByText('Clear conversation?')).toBeVisible();
      await dialog.getByRole('button', { name: 'Confirm clear' }).click();
      await expect(dialog.getByText('No saved conversations yet.')).toBeVisible({ timeout: 10_000 });
    });
  });
}
