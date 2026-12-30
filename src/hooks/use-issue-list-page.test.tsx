import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIssueListPage } from './use-issue-list-page';

const pool = vi.hoisted(() => ({ rows: {} as Record<string, { id: string }> }));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    issueStore: { findById: (id: string) => pool.rows[id] ?? null },
    labelStore: {},
    teamStore: { findById: () => ({ issueEstimationType: estimation.type }) },
    userStore: { currentUser: { id: 'me' } },
  }),
}));
const estimation = vi.hoisted(() => ({ type: 'notUsed' }));
const archive = vi.hoisted(() => vi.fn());
const update = vi.hoisted(() => vi.fn());
const copy = vi.hoisted(() => vi.fn());
const mayWrite = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/hooks/use-issue-write-guard', () => ({ useIssueWriteGuard: () => mayWrite }));
vi.mock('@/hooks/use-issue-update', () => ({ useIssueUpdate: () => update }));
vi.mock('@/hooks/use-issue-shortcuts', () => ({ copyIdentifier: copy }));
vi.mock('@/hooks/use-issue-removal', () => ({
  ISSUE_DELETE_MUTATION: '',
  useIssueRemoval: () => ({
    archive,
    deleteDialogProps: {},
    requestDelete: () => {},
    unarchive: () => {},
  }),
}));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('@/lib/transaction-queue', () => ({ TransactionQueue: class {} }));

const issues = [{ id: 'a' }, { id: 'b' }] as never;

function setup() {
  return renderHook(() =>
    useIssueListPage({ basePath: '/x', buildHref: id => `/x/${id}`, issues }),
  );
}

function setLarge(large: boolean) {
  window.matchMedia = ((q: string) => ({
    addEventListener: () => {},
    matches: large && q.includes('1024'),
    removeEventListener: () => {},
  })) as never;
}

describe('useIssueListPage property hotkeys', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('opens the popover on a wide viewport', () => {
    setLarge(true);
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'a' });
    expect(result.current.openProperty).toBe('assignee');
    expect(result.current.detailIssueId).toBeNull();
  });

  it('below lg, A opens the detail panel instead of a popover in a hidden cell', () => {
    setLarge(false);
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'a' });
    expect(result.current.openProperty).toBeNull();
    expect(result.current.detailIssueId).toBe('a');
  });

  it('status and priority stay inline on narrow viewports (their cells are visible)', () => {
    setLarge(false);
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 's' });
    expect(result.current.openProperty).toBe('status');
  });
});

describe('useIssueListPage issues as a function of the view mode', () => {
  it('resolves the issues for the live view mode and returns them', () => {
    const all = [{ id: 'a' }, { id: 'b' }] as never;
    const listOnly = [{ id: 'a' }] as never;
    const { result } = renderHook(() =>
      useIssueListPage({
        basePath: '/x',
        buildHref: id => `/x/${id}`,
        issues: mode => (mode === 'list' ? listOnly : all),
      }),
    );
    expect(result.current.issues).toEqual(listOnly);
    act(() => result.current.setViewMode('board'));
    expect(result.current.issues).toEqual(all);
  });
});

describe('useIssueListPage detail panel', () => {
  beforeEach(() => {
    setLarge(true);
    archive.mockReset();
    pool.rows = { a: { id: 'a' }, b: { id: 'b' } };
  });
  afterEach(() => {
    pool.rows = {};
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
  });

  it('Enter opens the cursor issue the same way a click does: URL and onOpen included', () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() =>
      useIssueListPage({ basePath: '/x', buildHref: id => `/x/${id}`, issues, onOpen }),
    );
    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(result.current.detailIssueId).toBe('a');
    expect(window.location.pathname).toBe('/x/a');
    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('stops cursor and archive keys while the panel covers the list; Escape closes it', () => {
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    act(() => result.current.handleOpen('b'));
    fireEvent.keyDown(window, { key: 'j' });
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(result.current.selectedId).toBe('a');
    expect(archive).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(result.current.detailIssueId).toBeNull();
    fireEvent.keyDown(window, { key: 'Backspace' });
    expect(archive).toHaveBeenCalledWith('a');
  });

  it('sends property keys to the open issue, not to the row behind it', () => {
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    act(() => result.current.handleOpen('b'));
    fireEvent.keyDown(window, { key: 's' });
    expect(result.current.openProperty).toBeNull();
    expect(result.current.detailOpenProperty).toBe('status');
  });

  it('Shift+P opens the panel with the project picker, since no row has a project cell', () => {
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'P', shiftKey: true });
    expect(result.current.openProperty).toBeNull();
    expect(result.current.detailIssueId).toBe('a');
    expect(result.current.detailOpenProperty).toBe('project');
  });

  it('Shift+E does nothing for a team without estimates', () => {
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'E', shiftKey: true });
    expect(result.current.openProperty).toBeNull();
    expect(result.current.detailIssueId).toBeNull();
    estimation.type = 'fibonacci';
    fireEvent.keyDown(window, { key: 'E', shiftKey: true });
    expect(result.current.openProperty).toBe('estimate');
    estimation.type = 'notUsed';
  });

  it('uses the panel when the row does not draw the cell (hidden column) or on the board', () => {
    document.body.innerHTML =
      '<div data-testid="issue-row" data-issue-id="a"><i data-property-cell="cycle"></i></div>';
    const { result } = setup();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'q' });
    expect(result.current.openProperty).toBe('cycle');
    fireEvent.keyDown(window, { key: 'd' });
    expect(result.current.detailOpenProperty).toBe('dueDate');

    act(() => result.current.closeDetail());
    act(() => result.current.setViewMode('board'));
    fireEvent.keyDown(window, { key: 'p' });
    expect(result.current.detailOpenProperty).toBe('priority');
  });
});

describe('useIssueListPage and browser history', () => {
  const go = async (move: () => void) => {
    await act(async () => {
      const moved = new Promise(resolve =>
        window.addEventListener('popstate', resolve, { once: true }),
      );
      move();
      await moved;
    });
  };
  beforeEach(() => {
    setLarge(true);
    pool.rows = { a: { id: 'a' }, b: { id: 'b' } };
    window.history.pushState(null, '', '/x');
  });
  afterEach(() => {
    pool.rows = {};
    window.history.replaceState(null, '', '/');
  });

  it('Back closes the panel and stays on the list; Forward reopens it', async () => {
    const { result } = setup();
    act(() => result.current.handleOpen('a'));
    act(() => result.current.handleOpen('b'));
    expect(window.location.pathname).toBe('/x/b');

    await go(() => window.history.back());
    expect(window.location.pathname).toBe('/x');
    expect(result.current.detailIssueId).toBeNull();

    await go(() => window.history.forward());
    expect(window.location.pathname).toBe('/x/b');
    expect(result.current.detailIssueId).toBe('b');
  });

  it('listens for Back once: one added while the router handles it would miss it', () => {
    const added = vi.spyOn(window, 'addEventListener');
    let prefix = '/x';
    const { rerender } = renderHook(() => {
      const base = prefix;
      return useIssueListPage({
        basePath: '/x',
        buildHref: id => `${base}/${id}`,
        issues: [{ id: 'a' }] as never,
      });
    });
    prefix = '/y';
    rerender();
    expect(added.mock.calls.filter(([type]) => type === 'popstate')).toHaveLength(1);
    added.mockRestore();
  });

  it('closing leaves no entry behind, however often an issue is opened', async () => {
    const { result } = setup();
    const before = window.history.length;
    for (const id of ['a', 'b', 'a']) {
      act(() => result.current.handleOpen(id));
      await go(() => result.current.closeDetail());
      expect(window.location.pathname).toBe('/x');
    }
    expect(window.history.length).toBe(before + 1);
  });

  it('opening another issue right after closing one ends up on that issue', async () => {
    const { result } = setup();
    act(() => result.current.handleOpen('a'));
    await go(() => {
      result.current.closeDetail();
      result.current.handleOpen('b');
    });
    expect(window.location.pathname).toBe('/x/b');
    expect(result.current.detailIssueId).toBe('b');
  });

  it('reopens the issue when Back returns to the list from another page', () => {
    const first = setup();
    act(() => first.result.current.handleOpen('a'));
    first.unmount();
    const second = setup();
    expect(second.result.current.detailIssueId).toBe('a');
  });
});

describe('useIssueListPage immediate hotkeys', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    pool.rows = { a: { id: 'a', identifier: 'ENG-1' } as never };
    update.mockReset();
    copy.mockReset();
  });
  afterEach(() => {
    pool.rows = {};
  });

  it('I assigns the selected row to the viewer; Ctrl+. copies its ID', () => {
    const { result } = setup();
    fireEvent.keyDown(window, { key: 'i' });
    expect(update).not.toHaveBeenCalled();
    act(() => result.current.setSelectedId('a'));
    fireEvent.keyDown(window, { key: 'i' });
    expect(update).toHaveBeenCalledWith('a', { assigneeId: 'me' });
    fireEvent.keyDown(window, { ctrlKey: true, key: '.' });
    expect(copy.mock.calls[0]?.[0]).toBe('ENG-1');
  });
});

describe('useIssueListPage bulk archive and delete', () => {
  it.each(['handleArchiveMany', 'handleDeleteMany'] as const)(
    '%s writes nothing when the write guard refuses',
    name => {
      mayWrite.mockReturnValueOnce(false);
      const { result } = setup();
      // The store and queue mocks have no write methods, so a write would throw.
      expect(() => act(() => result.current[name](['a']))).not.toThrow();
      expect(mayWrite).toHaveBeenLastCalledWith(['a']);
    },
  );
});
