import type { DndContext } from '@dnd-kit/core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardView } from './board-view';
import type { IssueRowData } from './issue-row';

type DndProps = React.ComponentProps<typeof DndContext>;
const dnd = vi.hoisted(() => ({ dropIds: [] as string[], props: {} as unknown }));
vi.mock('@dnd-kit/core', async importActual => {
  const actual = await importActual<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: DndProps) => {
      dnd.props = props;
      return <actual.DndContext {...props} />;
    },
    useDroppable: (args: Parameters<typeof actual.useDroppable>[0]) => {
      dnd.dropIds.push(String(args.id));
      return actual.useDroppable(args);
    },
  };
});
vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${Object.values(params).join(' ')}` : key,
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatDueDate: (v: string) => v }),
}));
vi.mock('@/hooks/use-pending-ids', () => ({ usePending: () => false }));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({ workflowStateStore: { findById: () => null } }),
}));

const states = [
  { color: 'c', id: 'todo', name: 'Todo', position: 1, type: 'unstarted' },
  { color: 'c', id: 'done', name: 'Done', position: 2, type: 'completed' },
] as never;
const users = [
  { avatarBackgroundColor: 'var(--muted)', displayName: 'Ana', id: 'ana', initials: 'A' },
] as never;

function issue(id: string, patch: Partial<IssueRowData> = {}): IssueRowData {
  return {
    assigneeId: null,
    createdAt: `2026-01-0${id.charCodeAt(0) - 64}`,
    id,
    identifier: `ENG-${id}`,
    labels: [],
    priority: 0,
    sortOrder: 0,
    stateId: 'todo',
    title: `Title ${id}`,
    ...patch,
  };
}

const onUpdate = vi.fn();
const onBulkUpdate = vi.fn();
const onOpen = vi.fn();

const board = (props: Partial<React.ComponentProps<typeof BoardView>> = {}) => (
  <BoardView
    groupBy="status"
    issues={[issue('A'), issue('B'), issue('C'), issue('D', { stateId: 'done' })]}
    labels={[]}
    onBulkUpdate={onBulkUpdate}
    onOpen={onOpen}
    onSelect={() => {}}
    onUpdate={onUpdate}
    selectedId={null}
    states={states}
    users={users}
    {...props}
  />
);

function drop(activeId: string, overId: string) {
  act(() =>
    (dnd.props as DndProps).onDragEnd?.({
      active: { id: activeId },
      over: { id: overId },
    } as never),
  );
}
const openButton = (id: string) =>
  screen.getByRole('button', { name: `issues.openIssueNamed:ENG-${id} Title ${id}` });

beforeEach(() => {
  dnd.dropIds = [];
  onUpdate.mockReset();
  onBulkUpdate.mockReset();
  onOpen.mockReset();
});

describe('BoardView keyboard access', () => {
  it('Enter on a card opens it; only the grip starts a drag', () => {
    render(board());
    // fireEvent returns false when the drag sensor called preventDefault,
    // which is what used to stop the browser from clicking the button.
    expect(fireEvent.keyDown(openButton('A'), { code: 'Enter', key: 'Enter' })).toBe(true);
    fireEvent.click(openButton('A'));
    expect(onOpen).toHaveBeenCalledWith('A');

    const grip = screen.getByRole('button', { name: 'issues.moveIssue:ENG-A' });
    expect(fireEvent.keyDown(grip, { code: 'Enter', key: 'Enter' })).toBe(false);
  });
});

describe('BoardView reordering', () => {
  it('moves a card down past a tied neighbour', () => {
    render(board());
    drop('A', 'B');
    // B is shifted out of the tie as a group; A gets a slot of its own.
    expect(onBulkUpdate).toHaveBeenCalledWith(['B'], { sortOrder: -1 });
    expect(onUpdate).toHaveBeenCalledWith('A', { sortOrder: -0.5 });
  });

  it('sets state and position together when dropped on a card in another column', () => {
    render(board());
    drop('A', 'D');
    expect(onUpdate).toHaveBeenCalledWith('A', { sortOrder: -1, stateId: 'done' });
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('writes no position under a grouping whose columns are not drawn in that order', () => {
    render(board({ groupBy: 'priority' }));
    drop('A', 'B');
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onBulkUpdate).not.toHaveBeenCalled();
  });
});

describe('BoardView swimlanes', () => {
  it('gives every lane its own drop targets, and a cross-lane drop changes that property', () => {
    render(
      board({
        issues: [issue('A'), issue('B', { assigneeId: 'ana' })],
        swimlaneBy: 'assignee',
      }),
    );
    const ids = [...new Set(dnd.dropIds)].filter(id => id.startsWith('column:'));
    expect(ids).toHaveLength(4);

    drop('A', ids.find(id => id.includes('ana') && id.includes('done')) as string);
    expect(onUpdate).toHaveBeenCalledWith('A', { assigneeId: 'ana', stateId: 'done' });
  });
});

describe('BoardView selection', () => {
  const select = (id: string) => fireEvent.click(openButton(id), { ctrlKey: true });

  it('shows a count, and Clear or Escape drops the selection', () => {
    render(board());
    select('A');
    select('B');
    expect(screen.getByText('issues.selectedCount:2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'issues.clearSelection' }));
    expect(screen.queryByText(/selectedCount/)).toBeNull();
    select('A');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText(/selectedCount/)).toBeNull();
  });

  it('forgets a card that left the board, so a group drag cannot change it', () => {
    const { rerender } = render(board());
    select('A');
    select('B');
    select('C');
    rerender(board({ issues: [issue('A'), issue('B'), issue('D', { stateId: 'done' })] }));
    expect(screen.getByText('issues.selectedCount:2')).toBeInTheDocument();
    drop('A', 'D');
    expect(onUpdate.mock.calls).toEqual([
      ['A', { stateId: 'done' }],
      ['B', { stateId: 'done' }],
    ]);
  });
});

it('says "no match" with a way to clear when filters empty the board', () => {
  const onClearFilters = vi.fn();
  render(board({ hasActiveFilters: true, issues: [], onClearFilters }));
  fireEvent.click(screen.getByRole('button', { name: 'issues.clearFilters' }));
  expect(onClearFilters).toHaveBeenCalled();
  expect(screen.queryByText('issues.noIssues')).toBeNull();
});

describe('BoardView with an archived state', () => {
  const archived = {
    archivedAt: '2026-01-01',
    color: 'c',
    id: 'old',
    name: 'Old',
    position: 3,
    type: 'started',
  };
  const all = [...(states as unknown as object[]), archived] as never;

  it('draws it while it holds an issue, which can leave but not be joined', () => {
    render(board({ issues: [issue('A'), issue('B', { stateId: 'old' })], states: all }));
    expect(openButton('B')).toBeVisible();
    drop('A', 'B');
    expect(onUpdate).not.toHaveBeenCalled();
    drop('B', 'A');
    expect(onUpdate).toHaveBeenCalledWith('B', expect.objectContaining({ stateId: 'todo' }));
  });

  it('does not draw it once it is empty', () => {
    render(board({ states: all }));
    expect(screen.queryByText('Old')).toBeNull();
  });
});

describe('BoardView announcements', () => {
  const say = (kind: 'onDragOver' | 'onDragStart', activeId: string, overId?: string) =>
    (dnd.props as DndProps).accessibility?.announcements?.[kind]?.({
      active: { id: activeId },
      over: overId ? { id: overId } : null,
    } as never);

  it('names the issue, the column and the position, never an internal id', () => {
    render(board());
    expect(say('onDragStart', 'A')).toContain('ENG-A');
    const over = say('onDragOver', 'A', 'D');
    expect(over).toContain('ENG-A');
    expect(over).toContain('Done');
    expect(over).toContain('issues.drag.position');
  });
});

describe('BoardView with a long column', () => {
  it('mounts only the cards near the viewport', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        disconnect() {}
        observe() {}
        unobserve() {}
      },
    );
    const many = Array.from({ length: 300 }, (_, i) =>
      issue('A', { id: `n${i}`, identifier: `ENG-${i}`, title: `Card ${i}` }),
    );
    // A page scrolls the board; the virtual column needs that ancestor.
    const { container } = render(
      <div style={{ overflowY: 'auto' }}>{board({ issues: many })}</div>,
    );
    expect(container.textContent).toContain('300');
    expect(screen.queryAllByRole('button', { name: /issues.openIssueNamed/ }).length).toBeLessThan(
      100,
    );
    vi.unstubAllGlobals();
  });
});
