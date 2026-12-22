import { expect, test } from '@playwright/test';
import { ADMIN_EMAIL, loginAs, MEMBER_EMAIL } from '../fixtures/auth';

/**
 * Auth session lifecycle:
 *   - signing out from the account menu lands on /login and stays signed out
 *   - clearing the access_token + refresh_token cookies has the same effect
 *
 * Signing out revokes the account's refresh tokens, so it uses its own login
 * rather than a shared `storageState`, and the member account: the parked
 * access cookies the other specs use stay valid for the length of a run.
 */
test.describe('Auth Session Lifecycle', () => {
  test('Sign out in the account menu ends the session', async ({ page }) => {
    await loginAs(page, MEMBER_EMAIL);

    await page.locator(`aside button[title="${MEMBER_EMAIL}"]`).click();
    await page.getByRole('button', { exact: true, name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);

    await page.goto('/');
    await expect(page).toHaveURL(/\/login/);
  });

  test('clearing auth cookies redirects subsequent requests to /login', async ({
    context,
    page,
  }) => {
    await loginAs(page, ADMIN_EMAIL);
    await context.clearCookies();
    await page.goto('/');
    await expect(page).toHaveURL(/\/login/);
  });
});
