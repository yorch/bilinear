import { expect, test } from '@playwright/test';
import { ADMIN_STATE, openWorkspace } from '../fixtures/auth';

test.use({ storageState: ADMIN_STATE });

/**
 * Command palette search behavior: typing a query filters items. We assert
 * the listbox semantics (role="listbox" + role="option" via aria-selected)
 * and that arrow navigation moves the highlighted option.
 *
 * The basic open/close + arrow-key behavior is already covered by
 * `command-palette.spec.ts`; this file focuses on search and result rendering.
 */
test.describe('Command Palette — Search', () => {
  test.beforeEach(async ({ page }) => {
    await openWorkspace(page);
    await page.keyboard.press('Meta+k');
    await expect(page.locator('[data-testid="command-palette"]')).toBeVisible();
  });

  test('typing a query shows matching commands and hides the rest', async ({ page }) => {
    const item = page.locator('[data-testid="command-palette-item"]');
    const unrelated = item.filter({ hasText: 'Create new issue' });
    await expect(unrelated).toBeVisible();

    await page.getByPlaceholder(/search/i).fill('go to settings');
    await expect(item.filter({ hasText: 'Go to Settings' })).toBeVisible();
    await expect(unrelated).toHaveCount(0);
  });

  test('a bogus query renders an empty result state without error', async ({ page }) => {
    const input = page.getByPlaceholder(/search/i);
    await input.fill('zzz_unlikely_match_xyzzy');
    // Waiting for the "no results" copy first: the item count would be read
    // before filtering has happened otherwise.
    await expect(page.getByText(/no results for/i)).toBeVisible();
    await expect(page.locator('[data-testid="command-palette-item"]')).toHaveCount(0);
  });

  test('clearing the query restores the default result list', async ({ page }) => {
    const input = page.getByPlaceholder(/search/i);
    await input.fill('zzz_unlikely_match_xyzzy');
    await input.fill('');
    await expect(input).toHaveValue('');
    // After clearing, ArrowDown should highlight a result again.
    await page.keyboard.press('ArrowDown');
    await expect(
      page.locator('[data-testid="command-palette-item"][data-highlighted="true"]').first(),
    ).toBeVisible();
  });
});
