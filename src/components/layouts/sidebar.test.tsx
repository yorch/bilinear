import { act, render, screen, waitFor } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBTeam } from '@/lib/db';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
const { storeHolder, gqlQuery } = vi.hoisted(() => ({
  gqlQuery: vi.fn(),
  storeHolder: {} as { current: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/providers/branding-provider', () => ({ useAppName: () => 'Bilinear' }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/acme/my-issues',
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ loading: false, logout: vi.fn(), user: null }),
}));
vi.mock('@/lib/graphql', () => ({ gql: vi.fn(), gqlQuery }));
vi.mock('@/components/layouts/workspace-switcher', () => ({ WorkspaceSwitcher: () => null }));
vi.mock('@/components/accent-toggle', () => ({ AccentToggle: () => null }));
vi.mock('@/components/language-toggle', () => ({ LanguageToggle: () => null }));
vi.mock('@/components/theme-toggle', () => ({ ThemeToggle: () => null }));

const { Sidebar } = await import('./sidebar');
const { clearViewerTeamRoles, loadViewerTeamRoles } = await import('@/lib/viewer-team-roles');

const team: DBTeam = {
  createdAt: '2026-01-01T00:00:00Z',
  id: 't1',
  key: 'ENG',
  name: 'Engineering',
  organizationId: 'org',
  triageEnabled: false,
} as DBTeam;

function signInAs(role: string) {
  runInAction(() => {
    storeHolder.current.syncStore.status = 'ready' as never;
    storeHolder.current.userStore.upsertMany([
      { avatarBgColor: '', displayName: 'Me', id: 'me', initials: 'ME' } as never,
    ]);
    storeHolder.current.userStore.setCurrentUserId('me');
    storeHolder.current.organizationMemberStore.pool.set('m1', {
      id: 'm1',
      role,
      userId: 'me',
    } as never);
  });
}

/** Lets `useVisibilityRefresh` take note of what is loaded before it changes. */
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 150)));

beforeEach(() => {
  storeHolder.current = new RootStore();
  storeHolder.current.teamStore.upsertMany([team]);
  gqlQuery.mockReset().mockResolvedValue([]);
  clearViewerTeamRoles();
});

describe('Sidebar teams', () => {
  it('follows a rename, key change and triage being turned on', async () => {
    signInAs('member');
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    expect(screen.getByRole('link', { name: /Engineering/ })).toHaveAttribute(
      'href',
      '/acme/team/ENG',
    );
    expect(screen.queryByRole('link', { name: 'nav.triage' })).toBeNull();

    // An update replaces a pool entry: the pool's size never changes.
    act(() => {
      storeHolder.current.teamStore.applySyncAction('U', 't1', {
        ...team,
        key: 'PLT',
        name: 'Platform',
        triageEnabled: true,
      });
    });

    expect(screen.getByRole('link', { name: /Platform/ })).toHaveAttribute(
      'href',
      '/acme/team/PLT',
    );
    expect(screen.getByRole('link', { name: 'nav.triage' })).toBeInTheDocument();
  });

  it('drops an archived team', async () => {
    signInAs('member');
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    act(() => {
      storeHolder.current.teamStore.applySyncAction('U', 't1', {
        ...team,
        archivedAt: '2026-02-01T00:00:00Z',
      });
    });
    expect(screen.queryByRole('link', { name: /Engineering/ })).toBeNull();
  });

  it('keeps a sub-team when its parent goes away', async () => {
    signInAs('member');
    act(() => {
      storeHolder.current.teamStore.upsertMany([
        { ...team, id: 't2', key: 'WEB', name: 'Web', parentId: 't1' },
      ]);
    });
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    act(() => storeHolder.current.teamStore.applySyncAction('D', 't1', null));
    expect(screen.queryByRole('link', { name: /Engineering/ })).toBeNull();
    expect(screen.getByRole('link', { name: /Web/ })).toBeInTheDocument();
  });

  it('offers "New team" to admins only', async () => {
    signInAs('member');
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    expect(screen.queryByRole('button', { name: 'nav.newTeam' })).toBeNull();

    act(() => signInAs('admin'));
    expect(screen.getByRole('button', { name: 'nav.newTeam' })).toBeInTheDocument();
  });

  it('hides team analytics from a guest of the team', async () => {
    signInAs('member');
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    const analytics = () =>
      screen
        .queryAllByRole('link', { name: 'nav.analytics' })
        .filter(link => link.getAttribute('href') === '/acme/team/ENG/analytics');
    expect(analytics()).toHaveLength(1);

    gqlQuery.mockResolvedValue([{ role: 'guest', teamId: 't1' }]);
    await act(async () => {
      await loadViewerTeamRoles(['t1']);
    });
    expect(analytics()).toHaveLength(0);
  });

  it('links a favorite cycle and initiative to the item itself', async () => {
    signInAs('member');
    const row = { createdAt: '', organizationId: 'org', userId: 'me' };
    gqlQuery.mockResolvedValue([
      {
        ...row,
        entity: {
          __typename: 'Cycle',
          cycleName: 'Sprint 4',
          id: 'c4',
          number: 4,
          teamId: 't1',
        },
        entityId: 'c4',
        entityType: 'Cycle',
        id: 'f1',
        sortOrder: 0,
      },
      {
        ...row,
        entity: { __typename: 'Initiative', id: 'i9', name: 'Grow' },
        entityId: 'i9',
        entityType: 'Initiative',
        id: 'f2',
        sortOrder: 1,
      },
    ]);
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    expect(screen.getByRole('link', { name: /Sprint 4/ })).toHaveAttribute(
      'href',
      '/acme/team/ENG/cycles/c4',
    );
    expect(screen.getByRole('link', { name: /Grow/ })).toHaveAttribute(
      'href',
      '/acme/initiatives/i9',
    );
  });

  it('drops a favorite whose project the viewer loses, and brings it back with access', async () => {
    signInAs('member');
    const project = { id: 'p1', name: 'Apollo', slugId: 'apollo' };
    const favorite = {
      createdAt: '',
      entity: { __typename: 'Project', ...project },
      entityId: 'p1',
      entityType: 'Project',
      id: 'f1',
      organizationId: 'org',
      sortOrder: 0,
      userId: 'me',
    };
    storeHolder.current.projectStore.upsertMany([project] as never);
    gqlQuery.mockResolvedValue([favorite]);
    await act(async () => {
      render(<Sidebar workspaceKey="acme" />);
    });
    expect(screen.getByRole('link', { name: /Apollo/ })).toBeInTheDocument();

    await settle();
    gqlQuery.mockResolvedValue([]);
    act(() => storeHolder.current.projectStore.applySyncAction('D', 'p1', null));
    await waitFor(() => expect(screen.queryByRole('link', { name: /Apollo/ })).toBeNull());

    gqlQuery.mockResolvedValue([favorite]);
    act(() => {
      storeHolder.current.projectStore.upsertMany([project] as never);
      storeHolder.current.syncStore.snapshotLoaded();
    });
    expect(await screen.findByRole('link', { name: /Apollo/ })).toBeInTheDocument();
  });
});
