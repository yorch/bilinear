import { act, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import TeamSettingsPage from './page';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => {} }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ key: 'ENG', workspace: 'acme' }),
  useRouter: () => ({ push: vi.fn() }),
}));
const { storeHolder } = vi.hoisted(() => ({ storeHolder: {} as { current: RootStore } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/lib/graphql', () => ({
  gql: vi.fn().mockResolvedValue({ data: {} }),
  gqlMutate: vi.fn(),
  gqlQuery: vi.fn().mockResolvedValue(null),
  isPermissionError: () => false,
}));

async function renderWith(status: string) {
  runInAction(() => {
    storeHolder.current.syncStore.status = status as never;
  });
  await act(async () => {
    render(<TeamSettingsPage />);
  });
}

beforeEach(() => {
  storeHolder.current = new RootStore();
});

describe('team settings with an empty team pool', () => {
  it.each(['idle', 'bootstrapping'])(
    'shows a skeleton, not "not found", while %s',
    async status => {
      await renderWith(status);
      expect(screen.queryByText('settings.team.notFound')).toBeNull();
      expect(screen.getByRole('status')).toBeInTheDocument();
    },
  );

  it('offers a retry when the bootstrap failed', async () => {
    await renderWith('error');
    expect(screen.queryByText('settings.team.notFound')).toBeNull();
    expect(screen.getByText('common.somethingWentWrong')).toBeInTheDocument();
  });

  it('says not found once the data is in', async () => {
    await renderWith('connected');
    expect(screen.getByText('settings.team.notFound')).toBeInTheDocument();
  });
});
