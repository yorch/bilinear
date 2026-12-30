import { fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBCycle, DBProject, DBTeam } from '@/lib/db';
import { TOUCH_TARGET_SQUARE } from '@/lib/utils';
import { RootStore } from '@/stores/root-store';
import { BulkActionBar } from './bulk-action-bar';

const { storeHolder } = vi.hoisted(() => ({ storeHolder: {} as { current: RootStore } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('next/navigation', () => ({ useParams: () => ({ key: 'ENG' }) }));

// jsdom does not implement <dialog>'s showModal/close; ConfirmDialog needs them.
HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

beforeEach(() => {
  storeHolder.current = new RootStore();
});

vi.mock('@/lib/viewer-team-roles', async original => ({
  ...(await original<typeof import('@/lib/viewer-team-roles')>()),
  canWriteToTeam: () => true,
  isTeamRolePending: () => false,
}));
vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));

vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({
    formatDate: (v: Date) => v.toISOString().slice(0, 10),
    formatDueDate: (v: string) => v,
    intlLocale: 'en-US',
  }),
}));

const base = {
  count: 2,
  labels: [],
  onClear: vi.fn(),
  onUpdate: vi.fn(),
  states: [],
  users: [],
};

describe('BulkActionBar', () => {
  it('reports the checked count and offers Archive only when the page can archive', () => {
    const onArchive = vi.fn();
    const { rerender } = render(<BulkActionBar {...base} onArchive={onArchive} />);
    expect(screen.getByText('issues.selectedCount:{"count":2}')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'issues.archive' }));
    expect(onArchive).toHaveBeenCalledTimes(1);

    // A page that cannot archive (no handler) must not render a dead button.
    rerender(<BulkActionBar {...base} />);
    expect(screen.queryByRole('button', { name: 'issues.archive' })).toBeNull();
  });

  it('clears the selection through the dedicated control', () => {
    const onClear = vi.fn();
    render(<BulkActionBar {...base} onClear={onClear} />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.clearSelection' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('offers Project, Cycle, Due date and Move to team, each writing the bulk patch', () => {
    const { teamStore, projectStore, cycleStore } = storeHolder.current;
    runInAction(() => {
      teamStore.applySyncAction('I', 't-eng', {
        createdAt: '1',
        id: 't-eng',
        key: 'ENG',
        name: 'Eng',
      } as DBTeam);
      teamStore.applySyncAction('I', 't-ops', {
        createdAt: '2',
        id: 't-ops',
        key: 'OPS',
        name: 'Ops',
      } as DBTeam);
      projectStore.applySyncAction('I', 'p1', { id: 'p1', name: 'Apollo' } as DBProject);
      cycleStore.applySyncAction('I', 'c1', {
        endsAt: '2026-03-15T00:00:00Z',
        id: 'c1',
        name: 'Sprint 7',
        number: 7,
        startsAt: '2026-03-01T00:00:00Z',
        teamId: 't-eng',
      } as DBCycle);
    });
    const onUpdate = vi.fn();
    render(<BulkActionBar {...base} onUpdate={onUpdate} />);

    const openMore = (entry: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'issues.bulkMore' }));
      fireEvent.click(screen.getByRole('button', { name: entry }));
    };
    openMore('issues.project');
    fireEvent.click(screen.getByRole('button', { name: 'Apollo' }));
    expect(onUpdate).toHaveBeenLastCalledWith({ projectId: 'p1', projectMilestoneId: null });

    openMore('issues.cycle');
    fireEvent.click(screen.getByRole('button', { name: /Sprint 7/ }));
    expect(onUpdate).toHaveBeenLastCalledWith({ cycleId: 'c1' });

    // Desktop primary trigger (the More copy is the phone-only twin).
    fireEvent.click(screen.getAllByRole('button', { name: 'issues.dueDate' })[0]);
    // The themed calendar replaces the native date input: picking a day writes `YYYY-MM-DD`.
    const now = new Date();
    const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-15`;
    fireEvent.click(document.querySelector(`[data-date="${key}"]`) as HTMLElement);
    expect(onUpdate).toHaveBeenLastCalledWith({ dueDate: key });

    fireEvent.click(screen.getAllByRole('button', { name: 'issues.dueDate' })[0]);
    fireEvent.click(screen.getByRole('button', { name: 'properties.dueDate.clearDate' }));
    expect(onUpdate).toHaveBeenLastCalledWith({ dueDate: null });

    openMore('issues.moveToTeam');
    fireEvent.click(screen.getByRole('button', { name: /OPS/ }));
    expect(onUpdate).toHaveBeenLastCalledWith({ teamId: 't-ops' });
  });

  it('on a multi-team selection shows Cycle disabled with an explanation instead of a team-less list', () => {
    const { cycleStore } = storeHolder.current;
    runInAction(() => {
      cycleStore.applySyncAction('I', 'c1', { id: 'c1', number: 1, teamId: 't-eng' } as DBCycle);
    });
    const { rerender } = render(<BulkActionBar {...base} mixedTeams />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkMore' }));
    const cycle = screen.getByRole('button', { name: 'issues.cycle' }) as HTMLButtonElement;
    expect(cycle.disabled).toBe(true);
    expect(cycle.title).toBe('issues.bulkCycleNeedsSameTeam');

    rerender(<BulkActionBar {...base} mixedTeams={false} teamId="t-eng" />);
    // The panel stays open across the rerender; the entry is now enabled.
    expect(
      (screen.getByRole('button', { name: 'issues.cycle' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('adds the picked label instead of replacing the labels each issue has', () => {
    const onUpdate = vi.fn();
    render(
      <BulkActionBar
        {...base}
        labels={[{ color: 'c', id: 'bug', name: 'Bug' }]}
        onUpdate={onUpdate}
      />,
    );
    fireEvent.click(screen.getAllByRole('button', { name: 'issues.label' })[0] as HTMLElement);
    fireEvent.click(screen.getAllByText('Bug')[0] as HTMLElement);
    expect(onUpdate).toHaveBeenCalledWith({ addLabelIds: ['bug'] });
  });

  it('asks for confirmation before deleting', () => {
    const onDelete = vi.fn();
    render(<BulkActionBar {...base} onDelete={onDelete} />);
    fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'common.delete' }).at(-1) as HTMLElement);
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('is a full-width wrapping bar on phones so Delete is never scrolled out of sight', () => {
    render(<BulkActionBar {...base} />);
    const bar = screen.getByTestId('bulk-action-bar');
    expect(bar.className).toContain('inset-x-0');
    expect(bar.className).toContain('flex-wrap');
    // md+ is held to one row (a bare `flex-nowrap` would also stop phones wrapping).
    expect(bar.className.split(' ')).not.toContain('flex-nowrap');
    expect(bar.className).toContain('md:flex-nowrap');
    expect(bar.className).not.toContain('overflow-x-auto');
  });

  it('keeps Archive and Delete together in one group, after the rest of the actions', () => {
    render(<BulkActionBar {...base} onArchive={vi.fn()} onDelete={vi.fn()} />);
    const archive = screen.getByRole('button', { name: 'issues.archive' });
    const del = screen.getByRole('button', { name: 'common.delete' });
    expect(archive.parentElement).toBe(del.parentElement);
    const more = screen.getByRole('button', { name: 'issues.bulkMore' });
    expect(more.compareDocumentPosition(archive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('phone Due date drill-in (via More) lifts the height cap, has no body scroll region of its own, and a 44px Close', () => {
    render(<BulkActionBar {...base} />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkMore' }));
    const moreEntry = screen
      .getAllByRole('button', { name: 'issues.dueDate' })
      .at(-1) as HTMLElement;
    const sheet = moreEntry.closest('.max-md\\:fixed');
    // The cap and the bottom offset both derive from the measured bar height.
    expect(sheet?.className).toContain('max-md:max-h-[calc(100dvh-var(--bulk-bar-height');
    expect(sheet?.className).toContain('max-md:bottom-[calc(var(--bulk-bar-height');
    expect(sheet?.className).not.toContain('6.5rem+env');
    fireEvent.click(moreEntry);
    const body = screen.getByTestId('bulk-more-body');
    expect(body.className).not.toContain('overflow-y-auto');
    expect(body.className).not.toContain('max-h-');
    expect(document.querySelector('[data-date]')).not.toBeNull();
    const closeBtn = screen.getByRole('button', { name: 'common.close' });
    for (const cls of TOUCH_TARGET_SQUARE.split(' ')) {
      expect(closeBtn.className).toContain(cls);
    }
    fireEvent.click(closeBtn);
    expect(screen.queryByTestId('bulk-more-body')).toBeNull();
  });

  it('lays the due-date presets out as a compact two-column grid', () => {
    render(<BulkActionBar {...base} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'issues.dueDate' })[0]);
    const today = screen.getByRole('button', { name: /properties\.dueDate\.today/ });
    const grid = today.parentElement as HTMLElement;
    expect(grid.className).toContain('grid-cols-2');
    expect(grid.children).toHaveLength(4);
  });

  it('publishes its measured height as --bulk-bar-height and removes it on unmount', () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(116);
    try {
      const { unmount } = render(<BulkActionBar {...base} />);
      expect(document.documentElement.style.getPropertyValue('--bulk-bar-height')).toBe('116px');
      unmount();
      expect(document.documentElement.style.getPropertyValue('--bulk-bar-height')).toBe('');
    } finally {
      spy.mockRestore();
    }
  });

  it('removes a label as well as adding one', () => {
    const onUpdate = vi.fn();
    const label = { color: 'c', id: 'l1', name: 'Bug' } as never;
    render(<BulkActionBar {...base} labels={[label]} onUpdate={onUpdate} />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkMore' }));
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkRemoveLabel' }));
    fireEvent.click(screen.getByRole('button', { name: /Bug/ }));
    expect(onUpdate).toHaveBeenLastCalledWith({ removeLabelIds: ['l1'] });
  });
});

describe('BulkActionBar labels', () => {
  const labels = [
    { color: 'c', id: 'ws', name: 'Workspace' },
    { color: 'c', id: 'eng', name: 'EngOnly', teamId: 't-eng' },
    { color: 'c', id: 'ops', name: 'OpsOnly', teamId: 't-ops' },
  ];
  const shown = () =>
    ['Workspace', 'EngOnly', 'OpsOnly'].filter(
      name => screen.queryByRole('button', { name }) !== null,
    );

  it('offers workspace labels only for a selection spanning teams', () => {
    render(<BulkActionBar {...base} labels={labels} mixedTeams />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.label' }));
    expect(shown()).toEqual(['Workspace']);
  });

  it("adds the shared team's labels", () => {
    render(<BulkActionBar {...base} labels={labels} teamId="t-eng" />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.label' }));
    expect(shown()).toEqual(['Workspace', 'EngOnly']);
  });

  it('can still remove a label the selection carries', () => {
    render(<BulkActionBar {...base} appliedLabelIds={['ops']} labels={labels} mixedTeams />);
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkMore' }));
    fireEvent.click(screen.getByRole('button', { name: 'issues.bulkRemoveLabel' }));
    expect(shown()).toEqual(['Workspace', 'OpsOnly']);
  });
});
