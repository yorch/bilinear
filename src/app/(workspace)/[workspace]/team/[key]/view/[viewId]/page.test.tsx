import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const viewer = vi.hoisted(() => ({
  filters: undefined as unknown,
  id: 'creator',
  issues: undefined as unknown[] | undefined,
  layout: 'list',
}));
const mutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlMutate: mutate }));
// jsdom does not implement <dialog>'s showModal/close.
HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn();

const captured: { builder?: Record<string, unknown>; list?: { issues: { id: string }[] } } = {};

vi.mock('next/navigation', () => ({
  useParams: () => ({ key: 'ENG', viewId: 'v1', workspace: 'acme' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => undefined }));
vi.mock('@/hooks/use-issue-update', () => ({ useIssueUpdate: () => vi.fn() }));
vi.mock('@/hooks/use-issues-bulk-update', () => ({ useIssuesBulkUpdate: () => vi.fn() }));
vi.mock('@/hooks/use-issue-list-page', () => ({
  useIssueListPage: ({ issues }: { issues: unknown }) => ({
    boardGroupBy: 'status',
    closeDetail: vi.fn(),
    deleteDialogProps: {},
    detailIssue: null,
    handleArchive: vi.fn(),
    handleArchiveMany: vi.fn(),
    handleDeleteMany: vi.fn(),
    handleOpen: vi.fn(),
    issues,
    openProperty: null,
    requestDelete: vi.fn(),
    selectedId: null,
    setBoardGroupBy: vi.fn(),
    setOpenProperty: vi.fn(),
    setSelectedId: vi.fn(),
    setSwimlaneBy: vi.fn(),
    setViewMode: vi.fn(),
    swimlaneBy: 'none',
    viewMode: 'list',
  }),
}));
vi.mock('@/components/issues/filter-builder', () => ({
  FilterBuilder: (props: Record<string, unknown>) => {
    captured.builder = props;
    return null;
  },
}));
vi.mock('@/components/issues/issue-list-view', () => ({
  IssueListView: (props: { issues: { id: string }[] }) => {
    captured.list = props;
    return null;
  },
}));
vi.mock('@/components/issues/board-controls', () => ({ BoardControls: () => null }));
vi.mock('@/components/issues/board-view', () => ({ BoardView: () => null }));
vi.mock('@/components/issues/lazy-issue-detail-panel', () => ({
  LazyIssueDetailPanel: () => null,
}));
vi.mock('@/components/issues/list-display-controls', () => ({
  ALL_GROUP_OPTIONS: [],
  ListDisplayControls: () => null,
}));
vi.mock('@/components/issues/view-toggle', () => ({ ViewToggle: () => null }));
vi.mock('@/components/layouts/favorite-toggle', () => ({ FavoriteToggle: () => null }));
vi.mock('@/components/roadmap/gantt-view', () => ({ GanttView: () => null }));
vi.mock('@/components/shared/confirm-dialog', () => ({ ConfirmDialog: () => null }));

const PAST = '2020-01-01';
const issue = (id: string, stateId: string) => ({
  assigneeId: null,
  createdAt: '2020-01-01T00:00:00.000Z',
  cycleId: null,
  dueDate: PAST,
  id,
  identifier: id,
  labels: [],
  priority: 0,
  projectId: null,
  sortOrder: 1,
  stateId,
  teamId: 't1',
  title: id,
  updatedAt: '2020-01-01T00:00:00.000Z',
});

vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    customFieldStore: { findDefinitionsByTeamId: () => [], findValue: () => null },
    customViewStore: {
      findById: () => ({
        creatorId: 'creator',
        filters: viewer.filters ?? {
          composition: 'and',
          conditions: [{ field: 'dueDate', operator: 'overdue' }],
        },
        id: 'v1',
        layout: viewer.layout,
        name: 'Overdue',
        shared: false,
      }),
    },
    cycleStore: {
      all: [{ id: 'c1', name: 'Sprint 1', number: 1, teamId: 't1' }],
      findByTeamId: () => [{ id: 'c1', name: 'Sprint 1', number: 1, teamId: 't1' }],
    },
    issueStore: {
      findByTeamId: () => viewer.issues ?? [issue('open', 's-todo'), issue('done', 's-done')],
    },
    labelStore: { all: [] },
    projectStore: { all: [{ id: 'p1', name: 'Apollo' }] },
    syncStore: { status: 'ready' },
    teamStore: {
      all: [{ id: 't1', issueEstimationType: 'tShirt', key: 'ENG', name: 'Eng' }],
      findById: () => ({ id: 't1', key: 'ENG' }),
      findByKey: () => ({
        id: 't1',
        issueEstimationType: 'tShirt',
        key: 'ENG',
        name: 'Eng',
        triageEnabled: true,
      }),
    },
    uiStore: { openCreateIssueModal: vi.fn() },
    userStore: { all: [], currentUser: { id: viewer.id } },
    workflowStateStore: {
      forIssues: () => [
        { id: 's-todo', name: 'Todo', position: 1, type: 'unstarted' },
        { id: 's-done', name: 'Done', position: 2, type: 'completed' },
        { id: 's-triage', name: 'Triage', position: 0, type: 'triage' },
      ],
    },
  }),
}));

const { default: CustomViewPage } = await import('./page');

describe('saved view page', () => {
  it('does not count a Done issue as overdue (filter context is passed)', () => {
    render(<CustomViewPage />);
    expect(captured.list?.issues.map(i => i.id)).toEqual(['open']);
  });

  it('gives the filter builder the cycle/project lookups and estimation scale', () => {
    render(<CustomViewPage />);
    expect(captured.builder?.cycles).toEqual([{ id: 'c1', label: expect.any(String), number: 1 }]);
    expect(captured.builder?.projects).toEqual([{ id: 'p1', name: 'Apollo' }]);
    expect(captured.builder?.estimationType).toBe('tShirt');
  });
});

describe('saved view ownership', () => {
  beforeEach(() => {
    viewer.id = 'creator';
    // The page is mocked into list mode, so a stored board layout reads as modified.
    viewer.layout = 'board';
    mutate.mockReset().mockResolvedValue({});
  });

  it('offers its creator the menu and Save', () => {
    render(<CustomViewPage />);
    expect(screen.getByTitle('customViews.viewMenu')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'common.save' })).toBeInTheDocument();
    expect(screen.queryByText('customViews.saveAsNew')).toBeNull();
  });

  it('offers a teammate only "save as new", which creates instead of updating', async () => {
    viewer.id = 'teammate';
    render(<CustomViewPage />);
    expect(screen.queryByTitle('customViews.viewMenu')).toBeNull();
    expect(screen.queryByRole('button', { name: 'common.save' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'customViews.saveAsNew' }));
    fireEvent.change(screen.getByLabelText('properties.saveView.name'), {
      target: { value: 'Mine' },
    });
    fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    await vi.waitFor(() => expect(mutate).toHaveBeenCalled());
    expect(mutate.mock.calls[0]?.[0]).toContain('customViewCreate');
    expect(mutate.mock.calls[0]?.[1]).toMatchObject({ input: { layout: 'list', name: 'Mine' } });
  });
});

describe('saved view contents', () => {
  const status = (value: string) => ({
    composition: 'and',
    conditions: [{ field: 'status', operator: 'eq', value }],
  });
  beforeEach(() => {
    viewer.id = 'creator';
    viewer.layout = 'list';
    viewer.filters = { composition: 'and', conditions: [] };
    viewer.issues = [
      { ...issue('late', 's-todo'), sortOrder: 9 },
      { ...issue('early', 's-todo'), sortOrder: 2 },
      issue('new', 's-triage'),
    ];
  });
  afterEach(() => {
    viewer.filters = undefined;
    viewer.issues = undefined;
  });

  it('uses the board order and leaves triage out, like the team page', () => {
    render(<CustomViewPage />);
    expect(captured.list?.issues.map(i => i.id)).toEqual(['early', 'late']);
  });

  it('shows triage issues when the view filters for that status', () => {
    viewer.filters = status('s-triage');
    render(<CustomViewPage />);
    expect(captured.list?.issues.map(i => i.id)).toEqual(['new']);
  });

  it('lets the creator share the view after saving it', async () => {
    mutate.mockReset().mockResolvedValue({});
    render(<CustomViewPage />);
    fireEvent.click(screen.getByTitle('customViews.viewMenu'));
    fireEvent.click(screen.getByText('customViews.edit'));
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    await vi.waitFor(() => expect(mutate).toHaveBeenCalled());
    expect(mutate.mock.calls[0]?.[0]).toContain('customViewUpdate');
    expect(mutate.mock.calls[0]?.[1]).toMatchObject({ input: { shared: true } });
  });
});
