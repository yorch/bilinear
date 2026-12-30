import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gql } from '@/lib/graphql';
import { toast } from '@/lib/toast';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ intlLocale: 'en-US' }) }));
const { holder } = vi.hoisted(() => ({ holder: {} as { current: unknown } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'acme' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/lib/graphql', () => ({
  gql: vi.fn(),
  gqlMutate: vi.fn(),
  gqlQuery: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('@/components/initiatives/initiative-health-badge', () => ({
  InitiativeHealthBadge: () => null,
  InitiativeHealthProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/layouts/favorite-toggle', () => ({ FavoriteToggle: () => null }));

const { default: InitiativesPage } = await import('@/app/(workspace)/[workspace]/initiatives/page');

let store: RootStore;
const as = (role: string) => {
  store.userStore.applySyncAction('I', 'u1', { id: 'u1' } as never);
  store.userStore.setCurrentUserId('u1');
  store.organizationMemberStore.upsertMany([{ id: 'm1', role, userId: 'u1' }] as never);
};

describe('InitiativesPage', () => {
  beforeEach(() => {
    store = new RootStore();
    holder.current = store;
    store.syncStore.setStatus('connected' as never);
  });
  afterEach(cleanup);

  it('offers create to members and not to guests', () => {
    as('member');
    render(<InitiativesPage />);
    expect(screen.getAllByText('initiatives.page.newInitiative')).not.toHaveLength(0);
    cleanup();
    as('guest');
    render(<InitiativesPage />);
    expect(screen.queryByText('initiatives.page.newInitiative')).toBeNull();
  });

  describe('creating', () => {
    const openRow = () => {
      as('member');
      render(<InitiativesPage />);
      fireEvent.click(screen.getAllByText('initiatives.page.newInitiative')[0] as HTMLElement);
      const input = screen.getByRole('textbox', { name: 'initiatives.page.namePlaceholder' });
      fireEvent.change(input, { target: { value: 'Q3' } });
      return input.closest('form') as HTMLFormElement;
    };

    it('sends one create however often the form is submitted', async () => {
      vi.mocked(gql)
        .mockReset()
        .mockReturnValue(new Promise(() => {}));
      const form = openRow();
      await act(async () => {
        fireEvent.submit(form);
      });
      await act(async () => {
        fireEvent.submit(form);
      });
      expect(gql).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: 'common.create' })).toBeDisabled();
    });

    it('says so when the request fails', async () => {
      vi.mocked(gql).mockReset().mockRejectedValue(new Error('offline'));
      const error = vi.spyOn(toast, 'error');
      const form = openRow();
      await act(async () => {
        fireEvent.submit(form);
      });
      expect(error).toHaveBeenCalledWith('initiatives.page.createFailed');
      expect(screen.getByRole('button', { name: 'common.create' })).toBeEnabled();
    });
  });

  it('shows the load failure instead of an empty list', () => {
    store.syncStore.setStatus('error');
    render(<InitiativesPage />);
    expect(screen.getByText('initiatives.page.failedToLoad')).toBeInTheDocument();
    expect(screen.queryByText('initiatives.page.emptyTitle')).toBeNull();
  });
});
