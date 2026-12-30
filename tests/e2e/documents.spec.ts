import { expect, type Page, test } from '@playwright/test';
import { ADMIN_STATE, openWorkspace } from '../fixtures/auth';
import { getTeamKey, getWorkspaceKey } from '../fixtures/workspace';

test.use({ storageState: ADMIN_STATE });

/**
 * Click the team docs page's one create control.
 *
 * The page offers exactly one at a time: the header "New document" button
 * once the team has documents, otherwise only the empty state's "Create your
 * first document" button. Which one a run sees depends on whether earlier
 * runs left documents behind (CI starts from a fresh seed; a reused local DB
 * does not), so wait for whichever has rendered, assert the other is absent,
 * and click the visible one.
 */
async function clickCreateDocument(page: Page) {
  const emptyStateCta = page.getByTestId('empty-state').getByRole('button');
  const headerCta = page.getByRole('button', { name: /^new document/i });

  await expect(emptyStateCta.or(headerCta)).toBeVisible({ timeout: 15_000 });

  if (await emptyStateCta.isVisible()) {
    await expect(headerCta).toHaveCount(0);
    await emptyStateCta.click();
  } else {
    await headerCta.click();
  }
}

/**
 * Documents — team-scoped doc creation and edit roundtrip.
 *
 * The team docs page renders DocumentList; clicking "New Document" creates a
 * doc via GraphQL and navigates to /<ws>/docs/<id>. The editor auto-saves
 * title changes after a 1s debounce; a reload then loads the saved title via
 * the sync bootstrap.
 */
test.describe('Documents', () => {
  test.beforeEach(async ({ page }) => {
    await openWorkspace(page);
  });

  test('docs page renders and creates a new document', async ({ page }) => {
    const ws = getWorkspaceKey(page);
    const team = getTeamKey(page);

    await page.goto(`/${ws}/team/${team}/docs`);

    // Page heading reflects the team.
    await expect(page.getByRole('heading', { name: /Docs/i }).first()).toBeVisible({
      timeout: 15_000,
    });

    // Clicking "New Document" creates a doc and routes to /docs/<id>.
    await clickCreateDocument(page);
    await page.waitForURL(`**/${ws}/docs/**`, { timeout: 10_000 });

    // Editor renders with the default Untitled placeholder.
    const titleInput = page.getByLabel('Document title');
    await expect(titleInput).toBeVisible({ timeout: 10_000 });
  });

  test('editing the title persists across reload', async ({ page }) => {
    const ws = getWorkspaceKey(page);
    const team = getTeamKey(page);

    await page.goto(`/${ws}/team/${team}/docs`);
    await expect(page.getByRole('heading', { name: /Docs/i }).first()).toBeVisible({
      timeout: 15_000,
    });

    await clickCreateDocument(page);
    await page.waitForURL(`**/${ws}/docs/**`, { timeout: 10_000 });

    const titleInput = page.getByLabel('Document title');
    await expect(titleInput).toBeVisible({ timeout: 10_000 });

    const title = `Doc title ${Date.now()}`;
    // Registered before typing, so the debounced save cannot be missed.
    const saved = page.waitForResponse(response => {
      const body = response.request().postData();
      return (
        response.url().includes('/api/graphql') &&
        !!body?.includes('mutation DocumentUpdate') &&
        body.includes(title)
      );
    });
    await titleInput.fill(title);
    const payload = await (await saved).json();
    expect(payload.data?.documentUpdate?.success).toBe(true);

    await page.reload();
    await expect(page.getByLabel('Document title')).toHaveValue(title, {
      timeout: 15_000,
    });
  });
});
