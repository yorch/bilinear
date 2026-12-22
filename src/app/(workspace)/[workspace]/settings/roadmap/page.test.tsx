import { act, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import RoadmapSettingsPage from './page';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => {} }));
vi.mock('next/navigation', () => ({ useParams: () => ({ workspace: 'acme' }) }));
const { storeHolder, gqlQuery } = vi.hoisted(() => ({
  gqlQuery: vi.fn(),
  storeHolder: {} as { current: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/lib/graphql', () => ({ gqlMutate: vi.fn(), gqlQuery }));

function signInAs(role: string) {
  runInAction(() => {
    storeHolder.current.userStore.upsertMany([{ id: 'me' } as never]);
    storeHolder.current.userStore.setCurrentUserId('me');
    storeHolder.current.organizationMemberStore.pool.set('m1', {
      id: 'm1',
      role,
      userId: 'me',
    } as never);
    storeHolder.current.projectStore.pool.set('p1', {
      color: '',
      createdAt: '2026-01-01T00:00:00Z',
      id: 'p1',
      name: 'Apollo',
      roadmapVisible: false,
      statusType: 'planned',
    } as never);
  });
}

beforeEach(() => {
  storeHolder.current = new RootStore();
  gqlQuery.mockReset().mockResolvedValue(null);
});

describe('public roadmap settings', () => {
  it.each(['member', 'guest'])('offers a %s no form and no publish toggle', async role => {
    signInAs(role);
    await act(async () => {
      render(<RoadmapSettingsPage />);
    });
    expect(screen.getByText('roadmap.settings.adminOnly')).toBeInTheDocument();
    expect(screen.getByText('Apollo')).toBeInTheDocument();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByRole('button', { name: 'roadmap.settings.saveSettings' })).toBeNull();
  });

  it('keeps the form and toggles for an admin', async () => {
    signInAs('admin');
    await act(async () => {
      render(<RoadmapSettingsPage />);
    });
    expect(screen.getByRole('switch', { name: /Apollo/ })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'roadmap.settings.saveSettings' }),
    ).toBeInTheDocument();
  });
});
