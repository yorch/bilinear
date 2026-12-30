import type { DndContext } from '@dnd-kit/core';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { observable, runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BoardView, boardKeyboardCoordinates } from './board-view';
import type { IssueRowData } from './issue-row';

type DndProps = React.ComponentProps<typeof DndContext>;
const dnd = vi.hoisted(() => ({
  dropIds: [] as string[],
  overlay: {} as { dropAnimation?: unknown },
  props: {} as unknown,
}));
vi.mock('@dnd-kit/core', async importActual => {
  const actual = await importActual<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: DndProps) => {
      dnd.props = props;
      return <actual.DndContext {...props} />;
    },
    DragOverlay: (props: React.ComponentProps<typeof actual.DragOverlay>) => {
      dnd.overlay = props;
      return <actual.DragOverlay {...props} />;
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
  useStore: () => ({ workflowStateStore: { findById: (id: string) => stateTypes.get(id) } }),
}));

const stateTypes = observable.map<string, { type: string }>();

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

describe('BoardView in a scrolled pane', () => {
  it('does not animate the drop, which would scroll the pane to the card', () => {
    render(board());
    expect(dnd.overlay.dropAnimation).toBeNull();
  });

  it('keeps the headings in view, with no scroller between them and the pane', () => {
    render(<div data-testid="pane">{board()}</div>);
    let node = screen.getByText('Done').parentElement;
    expect(node).toHaveClass('sticky', 'top-0');
    while (node && node.dataset.testid !== 'pane') {
      expect(node.className).not.toMatch(/overflow-/);
      node = node.parentElement;
    }
    expect(node).not.toBeNull();
  });
});

describe('dragging a card with the arrow keys', () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    bottom: top + height,
    height,
    left,
    right: left + width,
    top,
    width,
  });
  const targets = [
    ['col-1', rect(0, 0, 300, 600), true],
    ['A', rect(10, 10, 280, 100), false],
    ['B', rect(10, 120, 280, 100), false],
    ['col-2', rect(320, 0, 300, 600), true],
    ['C', rect(330, 10, 280, 100), false],
    ['D', rect(330, 120, 280, 100), false],
    ['col-3', rect(640, 0, 300, 600), true],
    // The next swimlane.
    ['low-2', rect(320, 700, 300, 600), true],
  ] as const;
  const press = (code: string, collisionRect: ReturnType<typeof rect>) =>
    boardKeyboardCoordinates(
      new KeyboardEvent('keydown', { code }) as never,
      {
        context: {
          active: { id: 'B' },
          collisionRect,
          droppableContainers: {
            getEnabled: () =>
              targets.map(([id, , isColumn]) => ({
                data: { current: isColumn ? { type: 'column' } : {} },
                id,
              })),
          },
          droppableRects: new Map(targets.map(([id, r]) => [id, r])),
        },
      } as never,
    );

  it('goes to the next column with the first press, at the same height', () => {
    expect(press('ArrowRight', rect(10, 120, 280, 100))).toEqual({ x: 330, y: 120 });
    expect(press('ArrowRight', rect(330, 120, 280, 100))).toEqual({ x: 650, y: 0 });
    expect(press('ArrowLeft', rect(650, 0, 280, 100))).toEqual({ x: 330, y: 10 });
  });

  it('stays put at the edge of the board', () => {
    expect(press('ArrowLeft', rect(10, 120, 280, 100))).toBeUndefined();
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

describe('BoardView card', () => {
  it("restyles its due date when the workflow state's type arrives or changes", () => {
    render(board({ issues: [issue('A', { dueDate: '2020-01-01' })] }));
    const due = () => screen.getByText('2020-01-01').className;
    expect(due()).not.toContain('text-muted-foreground');
    act(() => runInAction(() => stateTypes.set('todo', { type: 'completed' })));
    expect(due()).toContain('text-muted-foreground');
    stateTypes.clear();
  });
});
