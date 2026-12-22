import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { RootStore } from '@/stores/root-store';
import { TeamReadOnlyNotice } from './team-read-only-notice';

const holder = vi.hoisted(() => ({ store: {} as RootStore }));
const net = vi.hoisted(() => ({ gqlMutate: vi.fn(), gqlQuery: vi.fn() }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/graphql', () => net);

function setUp(orgRole: string, team: { private: boolean }) {
  holder.store = new RootStore();
  runInAction(() => {
    holder.store.userStore.upsertMany([{ id: 'me' } as never]);
    holder.store.userStore.setCurrentUserId('me');
    holder.store.organizationMemberStore.upsertMany([
      { id: 'm', role: orgRole, userId: 'me' } as never,
    ]);
    holder.store.teamStore.upsertMany([{ id: 't1', key: 'ENG', name: 'Eng', ...team } as never]);
  });
}

describe('TeamReadOnlyNotice', () => {
  beforeEach(() => {
    clearViewerTeamRoles();
    net.gqlMutate.mockReset().mockResolvedValue({});
    net.gqlQuery.mockReset().mockResolvedValue([]);
  });

  it('lets a member join a public team, then gets out of the way', async () => {
    setUp('member', { private: false });
    render(<TeamReadOnlyNotice teamId="t1" />);
    expect(screen.queryByRole('note')).toBeNull();

    await loadViewerTeamRoles(['t1']);
    net.gqlQuery.mockResolvedValue([{ role: 'member', teamId: 't1' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'teams.joinTeam: Eng' }));

    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
    expect(net.gqlMutate).toHaveBeenCalledWith(expect.stringContaining('teamJoin'), {
      teamId: 't1',
    });
  });

  it.each([
    ['guest', { private: false }],
    ['admin', { private: true }],
  ])('offers no join to a %s of %o', async (role, team) => {
    setUp(role, team);
    await loadViewerTeamRoles(['t1']);
    render(<TeamReadOnlyNotice teamId="t1" />);
    expect(screen.getByText('teams.readOnlyGuestNotice')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
