import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { observer } from 'mobx-react-lite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string, vars?: Record<string, unknown>) =>
    vars ? `${key} ${JSON.stringify(vars)}` : key;
  return { useTranslations: () => t };
});
const { gqlMutate, gqlQuery, holder } = vi.hoisted(() => ({
  gqlMutate: vi.fn(),
  gqlQuery: vi.fn(),
  holder: {} as { current: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('@/lib/graphql', () => ({ gqlMutate, gqlQuery }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const { InitiativeProjects, useInitiativeProjects } = await import('./initiative-projects');

const Host = observer(function Host() {
  return <InitiativeProjects {...useInitiativeProjects('i1')} initiativeId="i1" workspace="acme" />;
});

const as = (role: string) => {
  holder.current.userStore.applySyncAction('I', 'u1', { id: 'u1' } as never);
  holder.current.userStore.setCurrentUserId('u1');
  holder.current.organizationMemberStore.upsertMany([{ id: 'm1', role, userId: 'u1' }] as never);
};

beforeEach(() => {
  holder.current = new RootStore();
  holder.current.projectStore.upsertMany([
    { archivedAt: null, color: 'x', id: 'p1', name: 'Alpha', slugId: 'alpha', trashed: false },
    { archivedAt: null, color: 'x', id: 'p2', name: 'Beta', slugId: 'beta', trashed: false },
  ] as never);
  holder.current.initiativeStore.upsertProjectLinks([
    {
      id: 'l1',
      initiativeId: 'i1',
      projectId: 'p1',
      sortOrder: 0,
    },
  ] as never);
  gqlQuery.mockReset().mockResolvedValue({ projects: [{ id: 'p1', progress: 0.25 }] });
  gqlMutate.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

describe('InitiativeProjects', () => {
  it('lists the linked project with the progress the server counted, and links to it', async () => {
    as('member');
    await act(async () => void render(<Host />));
    expect(screen.getByRole('link', { name: 'Alpha' })).toHaveAttribute(
      'href',
      '/acme/project/alpha',
    );
    expect(screen.getByText('25%')).toBeInTheDocument();
  });

  it('lets a member link another project', async () => {
    as('member');
    await act(async () => void render(<Host />));
    fireEvent.click(screen.getByText('initiatives.row.addProject'));
    await act(async () => void fireEvent.click(screen.getByText('Beta')));
    expect(gqlMutate).toHaveBeenCalledWith(expect.stringContaining('initiativeAddProject'), {
      initiativeId: 'i1',
      projectId: 'p2',
    });
  });

  it('is read-only for a guest', async () => {
    as('guest');
    await act(async () => void render(<Host />));
    expect(screen.getByText('Alpha')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
