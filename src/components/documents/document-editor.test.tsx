import { act, fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import { DocumentEditor } from './document-editor';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'acme' }),
  useRouter: () => ({ push: vi.fn() }),
}));
const { storeHolder, gqlMutate } = vi.hoisted(() => ({
  gqlMutate: vi.fn(),
  storeHolder: {} as { current: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/lib/graphql', () => ({ gqlMutate }));
vi.mock('@/lib/transaction-queue', () => ({
  TransactionQueue: class {
    enqueue() {}
  },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/editor/tiptap-editor.lazy', () => ({
  TipTapEditor: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-readonly={readOnly ? 'true' : 'false'} data-testid="editor" />
  ),
}));

function seed(creatorId: string, archivedAt: string | null = null) {
  runInAction(() => {
    storeHolder.current.userStore.upsertMany([{ displayName: 'Me', id: 'me' } as never]);
    storeHolder.current.userStore.setCurrentUserId('me');
    storeHolder.current.documentStore.upsertMany([
      { archivedAt, content: '<p>x</p>', creatorId, id: 'd1', title: 'Plan' } as never,
    ]);
  });
}

async function openMenu() {
  await act(async () => {
    fireEvent.click(screen.getByTitle('documents.moreActions'));
  });
}

beforeEach(() => {
  storeHolder.current = new RootStore();
  gqlMutate.mockReset().mockResolvedValue({});
});

describe('DocumentEditor actions', () => {
  it('offers Delete to the creator only', async () => {
    seed('someone-else');
    render(<DocumentEditor documentId="d1" />);
    await openMenu();
    expect(screen.getByText('documents.archive')).toBeInTheDocument();
    expect(screen.queryByText('common.delete')).toBeNull();

    act(() => seed('me'));
    expect(screen.getByText('common.delete')).toBeInTheDocument();
  });

  it('shows an archived document read-only, with Restore', async () => {
    seed('me', '2026-01-01T00:00:00Z');
    render(<DocumentEditor documentId="d1" />);
    expect(screen.getByText('documents.archivedNotice')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'documents.titleLabel' })).toHaveAttribute(
      'readonly',
    );
    expect(screen.getByTestId('editor')).toHaveAttribute('data-readonly', 'true');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'common.restore' }));
    });
    expect(gqlMutate).toHaveBeenCalledWith(expect.stringContaining('documentUnarchive'), {
      id: 'd1',
    });
    expect(screen.queryByText('documents.archivedNotice')).toBeNull();
    expect(screen.getByTestId('editor')).toHaveAttribute('data-readonly', 'false');
  });
});
