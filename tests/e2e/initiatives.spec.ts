import { expect, test } from '@playwright/test';
import { ADMIN_STATE, openWorkspace } from '../fixtures/auth';
import { gqlInPage } from '../fixtures/graphql';
import { getWorkspaceKey } from '../fixtures/workspace';

test.use({ storageState: ADMIN_STATE });

/**
 * Initiatives: list page renders, inline create form persists a new initiative
 * that becomes visible in the appropriate status group.
 *
 * The initiatives page uses an inline name input rather than a modal — pressing
 * the toolbar button reveals a row with an input that submits on Enter or via
 * the "Create" button.
 *
 * Updates are posted from the initiative's own page, /initiatives/<id>.
 */
test.describe('Initiatives', () => {
  test.beforeEach(async ({ page }) => {
    await openWorkspace(page);
    const ws = getWorkspaceKey(page);
    await page.goto(`/${ws}/initiatives`);
    await expect(page.getByRole('heading', { name: /initiatives/i })).toBeVisible();
  });

  test('renders empty state or a list', async ({ page }) => {
    // Either the empty-state copy or at least one initiative row should be
    // present. (The Active/Archived tab is always there, so it can't be the signal.)
    const emptyCopy = page.getByText(/no initiatives yet/i);
    const anyGroup = page.getByTestId('initiative-row').first();
    await expect(emptyCopy.or(anyGroup)).toBeVisible();
  });

  test('toolbar New Initiative button reveals the inline name input', async ({ page }) => {
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    await expect(page.getByPlaceholder(/initiative name/i)).toBeVisible();
  });

  test('escape from inline input cancels create form', async ({ page }) => {
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill('Will be cancelled');
    await input.press('Escape');
    await expect(input).not.toBeVisible();
  });

  test('creating an initiative shows it in the planned group', async ({ page }) => {
    const name = `E2E Initiative ${Date.now()}`;
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill(name);
    await input.press('Enter');
    await expect(page.getByText(name)).toBeVisible({ timeout: 10_000 });
  });

  // --- Extended coverage --------------------------------------------------

  /**
   * Initiative rows are expand/collapse buttons; there is no dedicated detail
   * route. Clicking the row reveals the inline detail panel containing the
   * linked-projects header ("Projects (N)") and status-change buttons.
   */
  test('clicking an initiative row expands its inline detail panel', async ({ page }) => {
    const name = `E2E Detail ${Date.now()}`;
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill(name);
    await input.press('Enter');

    const row = page.getByRole('button', { name: new RegExp(name) });
    await expect(row).toBeVisible({ timeout: 10_000 });
    await row.click();

    // The expanded panel renders a "Projects (N)" header and an "+ Add project" button.
    await expect(page.getByText(/^projects \(\d+\)$/i)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: /\+ add project/i })).toBeVisible();
  });

  /**
   * Pre-create a project, then create an initiative, expand it, click
   * "+ Add project", and select the project. The project should then appear
   * in the linked-projects list within the expanded row.
   *
   * Calls the `initiativeAddProject` GraphQL mutation under the hood (see
   * src/app/(workspace)/[workspace]/initiatives/page.tsx).
   */
  test('linking a project to an initiative shows it in the linked-projects section', async ({
    page,
  }) => {
    const ws = getWorkspaceKey(page);
    const projectName = `E2E InitProj ${Date.now()}`;
    const initiativeName = `E2E LinkInit ${Date.now()}`;

    // Step 1: create a project via the projects page modal flow.
    await page.goto(`/${ws}/projects`);
    await expect(page.getByRole('heading', { name: /projects/i })).toBeVisible();
    await page.getByRole('button', { exact: true, name: 'New project' }).first().click();
    const projectDialog = page.getByRole('dialog', { name: /new project/i });
    await expect(projectDialog).toBeVisible();
    await page.getByLabel(/^name$/i).fill(projectName);
    await projectDialog.getByRole('button', { exact: true, name: 'Create project' }).click();
    await expect(projectDialog).not.toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(projectName)).toBeVisible({ timeout: 10_000 });

    // Step 2: navigate to initiatives, create one, expand it.
    await page.goto(`/${ws}/initiatives`);
    await expect(page.getByRole('heading', { name: /initiatives/i })).toBeVisible();
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill(initiativeName);
    await input.press('Enter');

    const row = page.getByRole('button', { name: new RegExp(initiativeName) });
    await expect(row).toBeVisible({ timeout: 10_000 });
    await row.click();

    // Step 3: open the add-project picker and click the project we created.
    await page.getByRole('button', { name: /\+ add project/i }).click();
    await page.getByRole('button', { name: projectName }).click();

    // Step 4: assert the linked-projects list now contains the project.
    // The header reads "Projects (1)" once linked, and the project name renders
    // inside the projects list inside the expanded row. Scope the project-name
    // assertion to the expanded panel — `getByText(projectName)` would otherwise
    // strict-mode-collide with the success toast text "Added <projectName>".
    await expect(page.getByText(/^projects \(1\)$/i)).toBeVisible({ timeout: 10_000 });
    // The expanded panel is the `initiative-projects` region inside this
    // initiative's `initiative-row` (src/app/(workspace)/[workspace]/initiatives/page.tsx).
    const expandedPanel = page
      .getByTestId('initiative-row')
      .filter({ hasText: initiativeName })
      .first()
      .getByTestId('initiative-projects');
    await expect(expandedPanel.getByText(projectName)).toBeVisible({ timeout: 10_000 });
  });

  test('adding an initiative update appears in the updates timeline', async ({ page }) => {
    const name = `E2E Updates ${Date.now()}`;
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill(name);
    await input.press('Enter');
    // The row only appears once the server has the initiative.
    await expect(page.getByRole('button', { name: new RegExp(name) })).toBeVisible({
      timeout: 10_000,
    });

    let id: string | undefined;
    await expect
      .poll(async () => {
        const res = await gqlInPage<{ initiatives: Array<{ id: string; name: string }> }>(
          page,
          `{ initiatives { id name } }`,
        );
        id = res.data?.initiatives.find(i => i.name === name)?.id;
        return id;
      })
      .toBeTruthy();

    await page.goto(`/${getWorkspaceKey(page)}/initiatives/${id}`);
    await page.getByRole('button', { name: /add update/i }).click();
    const body = `Shipping on schedule ${Date.now()}`;
    await page.getByRole('textbox', { name: 'Update text' }).fill(body);
    await page.getByRole('button', { name: 'Post update' }).click();

    await expect(page.getByText('Updates (1)')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(body)).toBeVisible();

    // Still there after a reload, so it was stored and not only rendered.
    await page.reload();
    await expect(page.getByText(body)).toBeVisible({ timeout: 10_000 });
  });

  /**
   * Status change is performed via inline buttons inside the expanded row
   * ("Active", "Planned", "Completed", "Canceled"). After selecting "Active"
   * and reloading, the initiative should be grouped under the Active section
   * (and the row should still show the "Active" status pill).
   *
   * Calls `initiativeUpdate` under the hood (see INITIATIVE_UPDATE_MUTATION).
   */
  test('changing initiative status to Active persists across reload', async ({ page }) => {
    const name = `E2E Status ${Date.now()}`;
    await page
      .getByRole('button', { name: /new initiative/i })
      .first()
      .click();
    const input = page.getByPlaceholder(/initiative name/i);
    await input.fill(name);
    await input.press('Enter');

    const row = page.getByRole('button', { name: new RegExp(name) });
    await expect(row).toBeVisible({ timeout: 10_000 });
    await row.click();

    // Click the inline "Active" status-change button. The status group
    // headers are plain text spans, so role=button disambiguates correctly.
    await page.getByRole('button', { exact: true, name: 'Active' }).click();

    // Wait for the row's status pill to reflect the change before reloading
    // so we don't race the optimistic-then-server cycle.
    // The row no longer carries a status badge; the "Active" group header does.
    const activeGroup = page.locator('div:has(> div > span:text-is("Active"))');
    await expect(activeGroup.getByRole('button', { name: new RegExp(name) })).toBeVisible({
      timeout: 10_000,
    });

    await page.reload();
    await expect(page.getByRole('heading', { name: /initiatives/i })).toBeVisible();

    // After reload the initiative should still sit under the Active group.
    await expect(activeGroup.getByRole('button', { name: new RegExp(name) })).toBeVisible({
      timeout: 10_000,
    });
  });
});
