import { act, fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import { DocumentEditor } from './document-editor';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'acme' }),
  useRouter: () => ({ push: vi.fn() }),
}));
const { enqueue, roles, storeHolder, gqlMutate } = vi.hoisted(() => ({
  enqueue: vi.fn(),
  gqlMutate: vi.fn(),
  roles: { canWrite: true },
  storeHolder: {} as { current: RootStore },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/lib/viewer-team-roles', () => ({
  canWriteToTeam: () => roles.canWrite,
  isTeamRolePending: () => false,
}));
vi.mock('@/lib/graphql', () => ({ gqlMutate }));
vi.mock('@/lib/transaction-queue', () => ({
  TransactionQueue: class {
    enqueue = enqueue;
  },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/editor/tiptap-editor.lazy', () => ({
  TipTapEditor: ({
    content,
    onChange,
    readOnly,
  }: {
    content: string;
    onChange: typeof change;
    readOnly?: boolean;
  }) => {
    change = onChange;
    shown = content;
    return <div data-readonly={readOnly ? 'true' : 'false'} data-testid="editor" />;
  },
}));

let change: (
  html: string,
  change: { loaded?: { html: string }; remote: boolean; synced: boolean },
) => void;
let shown: string;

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

  it('offers a guest neither Archive nor Restore on a document someone else wrote', () => {
    storeHolder.current.organizationMemberStore.upsertMany([
      { id: 'm1', role: 'guest', userId: 'me' },
    ] as never);
    seed('someone-else');
    render(<DocumentEditor documentId="d1" />);
    expect(screen.queryByTitle('documents.moreActions')).toBeNull();

    act(() => seed('someone-else', '2026-01-01T00:00:00Z'));
    expect(screen.queryByRole('button', { name: 'common.restore' })).toBeNull();

    act(() => seed('me', '2026-01-01T00:00:00Z'));
    expect(screen.getByRole('button', { name: 'common.restore' })).toBeInTheDocument();
  });
});

describe('DocumentEditor saving', () => {
  const inputs = () => enqueue.mock.calls.map(call => call[1].input);

  beforeEach(() => {
    vi.useFakeTimers();
    enqueue.mockReset();
    seed('me');
    render(<DocumentEditor documentId="d1" />);
  });
  afterEach(() => vi.useRealTimers());

  it("does not save somebody else's edit, but includes it in one of mine", () => {
    act(() => change('<p>theirs</p>', { remote: true, synced: true }));
    act(() => vi.runAllTimers());
    expect(inputs()).toEqual([]);

    act(() => change('<p>mine</p>', { remote: false, synced: false }));
    act(() => change('<p>mine, theirs</p>', { remote: true, synced: true }));
    act(() => vi.runAllTimers());
    expect(inputs()).toEqual([{ content: '<p>mine, theirs</p>' }]);
  });

  it('leaves text the live document has to the server, which knows what else is stored', () => {
    act(() => change('<p>mine</p>', { remote: false, synced: true }));
    act(() => vi.runAllTimers());
    expect(inputs()).toEqual([]);
  });

  const store = () => storeHolder.current.documentStore;

  it('replaces its own saves with the live text once, with a base for a late delivery only', () => {
    act(() => change('<p>a</p>', { remote: false, synced: false }));
    act(() => vi.runAllTimers());
    act(() => change('<p>ab</p>', { remote: false, synced: true }));
    act(() => vi.runAllTimers());
    expect(inputs()[1]).toEqual({ content: '<p>ab</p>' });
    expect(enqueue.mock.calls[1][3]).toEqual({ lateInput: { contentBase: '<p>a</p>' } });
  });

  it('starts from its own last save, before that has come back', () => {
    act(() => change('<p>a</p>', { remote: false, synced: false }));
    act(() => vi.runAllTimers());
    act(() => change('<p>ab</p>', { remote: false, synced: false }));
    act(() => vi.runAllTimers());
    expect(inputs()[1]).toEqual({ content: '<p>ab</p>', contentBase: '<p>a</p>' });
  });

  it("starts from a colleague's text once the editor shows that", () => {
    const [first, second] = [{ html: '<p>x</p>' }, { html: '<p>theirs</p>' }];
    act(() => change('<p>a</p>', { loaded: first, remote: false, synced: false }));
    act(() => vi.runAllTimers());
    act(() => change('<p>theirs b</p>', { loaded: second, remote: false, synced: false }));
    act(() => vi.runAllTimers());
    expect(inputs()[1]).toEqual({ content: '<p>theirs b</p>', contentBase: '<p>theirs</p>' });
  });

  it('does not show the editor other text while an edit is unsaved', () => {
    act(() => change('<p>a</p>', { remote: false, synced: false }));
    act(() => store().optimisticUpdate('d1', { content: '<p>theirs</p>' }));
    expect(shown).toBe('<p>x</p>');
    act(() => vi.runAllTimers());
    act(() => enqueue.mock.calls[0][2].onError());
    expect(shown).toBe('<p>x</p>');
    fireEvent.click(screen.getByText('documents.saveFailed'));
    act(() => enqueue.mock.calls[1][2].onSuccess());
    expect(shown).toBe('<p>a</p>');
  });

  it('says what unsynced text started from, also when a save is repeated', () => {
    act(() => change('<p>a</p>', { remote: false, synced: false }));
    act(() => vi.runAllTimers());
    act(() => enqueue.mock.calls[0][2].onError());
    fireEvent.click(screen.getByText('documents.saveFailed'));
    act(() => enqueue.mock.calls[1][2].onSuccess());
    act(() => change('<p>ab</p>', { remote: false, synced: false }));
    act(() => vi.runAllTimers());
    expect(inputs()).toEqual([
      { content: '<p>a</p>', contentBase: '<p>x</p>' },
      { content: '<p>a</p>', contentBase: '<p>x</p>' },
      { content: '<p>ab</p>', contentBase: '<p>a</p>' },
    ]);
  });
});

it('is view-only for someone who cannot write to its team', () => {
  roles.canWrite = false;
  seed('me');
  act(() => {
    storeHolder.current.documentStore.optimisticUpdate('d1', { teamId: 't1' });
  });
  render(<DocumentEditor documentId="d1" />);
  roles.canWrite = true;
  expect(screen.getByRole('note')).toBeInTheDocument();
  expect(screen.getByTestId('editor')).toHaveAttribute('data-readonly', 'true');
  expect(screen.getByRole('textbox')).toHaveAttribute('readonly');
  expect(screen.queryByTitle('documents.moreActions')).toBeNull();
});
