import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { WorkspaceSwitcher } from './workspace-switcher';

const { fetchOrgs, switchTo } = vi.hoisted(() => ({ fetchOrgs: vi.fn(), switchTo: vi.fn() }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-organization-switch', async importActual => ({
  ...(await importActual<typeof import('@/hooks/use-organization-switch')>()),
  fetchViewerOrganizations: fetchOrgs,
  useOrganizationSwitch: () => ({ switching: null, switchTo }),
}));

it('switches to the start page of the other workspace, not to the same path in it', async () => {
  const org = (id: string, current: boolean) => ({
    current,
    id,
    logoUrl: null,
    name: `Org ${id}`,
    role: 'member',
    urlKey: id,
  });
  fetchOrgs.mockResolvedValue([org('one', true), org('two', false)]);
  switchTo.mockResolvedValue(undefined);
  window.history.replaceState(null, '', '/one/team/ENG');
  render(<WorkspaceSwitcher collapsed={false} fallbackLabel="One" />);
  fireEvent.click(await screen.findByRole('button', { expanded: false }));
  fireEvent.click(screen.getByText('Org two'));
  await vi.waitFor(() => expect(switchTo).toHaveBeenCalled());
  expect(switchTo.mock.calls[0]).toEqual(['two']);
});
