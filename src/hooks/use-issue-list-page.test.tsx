import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIssueListPage } from './use-issue-list-page';

const pool = vi.hoisted(() => ({ rows: {} as Record<string, { id: string }> }));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    issueStore: { findById: (id: string) => pool.rows[id] ?? null },
    labelStore: {},
    teamStore: { findById: () => ({ issueEstimationType: estimation.type }) },
  }),
}));
const estimation = vi.hoisted(() => ({ type: 'notUsed' }));
const archive = vi.hoisted(() => vi.fn());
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
