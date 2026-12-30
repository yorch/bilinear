import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ formatDate: () => 'd' }) }));
const { holder, gql, gqlQuery } = vi.hoisted(() => ({
  gql: vi.fn(() => Promise.resolve({ data: {} })),
  gqlQuery: vi.fn(),
  holder: {} as { current: unknown },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('@/lib/graphql', () => ({ gql, gqlMutate: vi.fn(), gqlQuery }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/cycles/burndown-chart', () => ({ BurndownChart: () => null }));
vi.mock('@/components/cycles/burnup-chart', () => ({ BurnupChart: () => null }));
vi.mock('@/components/shared/planning-issue-parts', () => ({
  IssueStateDot: () => null,
  IssueTrailing: () => null,
}));

HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

const { CycleDetailView } = await import('./cycle-detail-view');

describe('CycleDetailView', () => {
  beforeEach(async () => {
    const store = new RootStore();
    holder.current = store;
    store.cycleStore.applySyncAction('I', 'c1', {
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
      id: 'c1',
      name: 'Sprint',
      number: 1,
      startsAt: new Date(Date.now() - 86_400_000).toISOString(),
      teamId: 't1',
    } as never);
    store.issueStore.upsertMany([
      { cycleId: 'c1', id: 'i1', identifier: 'ENG-1', stateId: 's', teamId: 't1', title: 'Fix it' },
    ] as never);
    gqlQuery.mockImplementation((_q: string, _v: unknown, field: string) =>
      Promise.resolve(field === 'cycle' ? { progress: 0.5, scope: 4 } : null),
    );
    gql.mockClear();
    gqlQuery.mockResolvedValueOnce([{ role: 'member', teamId: 't1' }]);
    await loadViewerTeamRoles(['t1']);
    render(<CycleDetailView cycleId="c1" teamKey="ENG" workspaceKey="acme" />);
    await act(async () => {});
  });
  afterEach(() => {
    cleanup();
    clearViewerTeamRoles();
  });

  it('links an issue to the issue, not the team list', () => {
    expect(screen.getByRole('link', { name: 'Fix it' }).getAttribute('href')).toContain('i1');
  });

  it('keeps "remove" reachable by keyboard and touch', () => {
    const button = screen.getByTitle('cycles.detail.removeFromCycle');
    expect(button.className.split(' ')).not.toContain('hidden');
  });

  it('does not request the scope metrics a team guest is refused', async () => {
    const requested = () => gqlQuery.mock.calls.map(call => call[2]);
    expect(requested()).toContain('analyticsCycleScopeMetrics');
    expect(requested()).toContain('cycleBurndown');
    expect(requested()).toContain('cycleVelocity');
    cleanup();
    gqlQuery.mockResolvedValueOnce([{ role: 'guest', teamId: 't1' }]);
    await loadViewerTeamRoles(['t1']);
    gqlQuery.mockClear();
    try {
      render(<CycleDetailView cycleId="c1" teamKey="ENG" workspaceKey="acme" />);
      await act(async () => {});
      expect(requested()).toContain('cycle');
      expect(requested()).not.toContain('analyticsCycleScopeMetrics');
      // Burndown and velocity are team-wide aggregates too: refused, so not asked.
      expect(requested()).not.toContain('cycleBurndown');
      expect(requested()).not.toContain('cycleVelocity');
    } finally {
      clearViewerTeamRoles();
    }
  });

  it('offers a workspace guest nothing that changes the cycle', async () => {
    cleanup();
    const store = holder.current as RootStore;
    store.userStore.pool.set('me', { displayName: 'Me', id: 'me' } as never);
    store.userStore.setCurrentUserId('me');
    store.organizationMemberStore.applySyncAction('I', 'om', {
      id: 'om',
      role: 'guest',
      userId: 'me',
    } as never);
    render(<CycleDetailView cycleId="c1" teamKey="ENG" workspaceKey="acme" />);
    await act(async () => {});

    expect(screen.queryByRole('button', { name: 'cycles.detail.rollOver' })).toBeNull();
    expect(screen.queryByTitle('cycles.detail.moreActions')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sprint' })).toBeDisabled();
    // Their own issues are still theirs to plan.
    expect(screen.getByTitle('cycles.detail.removeFromCycle')).toBeInTheDocument();
  });

  it('offers to roll a completed cycle over again only while it holds unfinished work', async () => {
    cleanup();
    const store = holder.current as RootStore;
    store.cycleStore.optimisticUpdate('c1', { completedAt: new Date().toISOString() });
    render(<CycleDetailView cycleId="c1" teamKey="ENG" workspaceKey="acme" />);
    await act(async () => {});
    expect(screen.getByRole('button', { name: 'cycles.detail.rollOver' })).toBeInTheDocument();
    await act(async () => store.issueStore.optimisticUpdate('i1', { cycleId: null }));
    expect(screen.queryByRole('button', { name: 'cycles.detail.rollOver' })).toBeNull();
  });

  it('says when a completed cycle counted issues it no longer lists, and keeps its done work', async () => {
    cleanup();
    const store = holder.current as RootStore;
    store.workflowStateStore.upsertMany([{ id: 's', teamId: 't1', type: 'completed' }] as never);
    render(<CycleDetailView cycleId="c1" teamKey="ENG" workspaceKey="acme" />);
    await act(async () => {});
    expect(screen.queryByText('cycles.detail.leftSinceCompleted')).toBeNull();
    expect(screen.getByTitle('cycles.detail.removeFromCycle')).toBeInTheDocument();
    await act(async () =>
      store.cycleStore.optimisticUpdate('c1', { completedAt: new Date().toISOString() }),
    );
    expect(screen.getByText('cycles.detail.leftSinceCompleted')).toBeInTheDocument();
    expect(screen.queryByTitle('cycles.detail.removeFromCycle')).toBeNull();
  });

  it.each([
    ['name', () => screen.getByRole('button', { name: 'Sprint' }), 'cycles.create.name'],
    [
      'description',
      () => screen.getByRole('button', { name: 'cycles.detail.addDescription' }),
      'cycles.create.description',
    ],
  ])('does not write an untouched %s over a remote edit', async (field, open, label) => {
    const store = holder.current as RootStore;
    const patch = vi.spyOn(store.cycleStore, 'optimisticUpdate');
    fireEvent.click(open());
    await act(async () =>
      store.cycleStore.applySyncAction('U', 'c1', {
        ...store.cycleStore.findById('c1'),
        [field]: 'Renamed elsewhere',
      } as never),
    );
    fireEvent.blur(screen.getByRole('textbox', { name: label }));
    expect(patch).not.toHaveBeenCalled();
  });

  it('writes a typed name', () => {
    const store = holder.current as RootStore;
    const patch = vi.spyOn(store.cycleStore, 'optimisticUpdate');
    fireEvent.click(screen.getByRole('button', { name: 'Sprint' }));
    const input = screen.getByRole('textbox', { name: 'cycles.create.name' });
    fireEvent.change(input, { target: { value: 'Next' } });
    fireEvent.blur(input);
    expect(patch).toHaveBeenCalledWith('c1', { name: 'Next' });
  });

  it.each(['', '  Sprint '])('forgets a name draft it did not save (%j)', draft => {
    const store = holder.current as RootStore;
    const patch = vi.spyOn(store.cycleStore, 'optimisticUpdate');
    fireEvent.click(screen.getByRole('button', { name: 'Sprint' }));
    const input = screen.getByRole('textbox', { name: 'cycles.create.name' });
    fireEvent.change(input, { target: { value: draft } });
    fireEvent.blur(input);
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sprint' }));
    expect(screen.getByRole('textbox', { name: 'cycles.create.name' })).toHaveValue('Sprint');
  });

  it('forgets a description draft that only added spaces', () => {
    fireEvent.click(screen.getByRole('button', { name: 'cycles.detail.addDescription' }));
    const box = screen.getByRole('textbox', { name: 'cycles.create.description' });
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.blur(box);
    fireEvent.click(screen.getByRole('button', { name: 'cycles.detail.addDescription' }));
    expect(screen.getByRole('textbox', { name: 'cycles.create.description' })).toHaveValue('');
  });

  it.each([
    ['name', 'Sprint', 'cycles.create.name'],
    ['description', 'cycles.detail.addDescription', 'cycles.create.description'],
  ])('follows remote edits of the %s again after Escape', async (field, button, label) => {
    const store = holder.current as RootStore;
    fireEvent.click(screen.getByRole('button', { name: button }));
    const input = screen.getByRole('textbox', { name: label });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'draft' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    await act(async () =>
      store.cycleStore.applySyncAction('U', 'c1', {
        ...store.cycleStore.findById('c1'),
        [field]: 'Renamed elsewhere',
      } as never),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Renamed elsewhere' }));
    expect(screen.getByRole('textbox', { name: label })).toHaveValue('Renamed elsewhere');
  });

  it('names the icon-only back link', () => {
    expect(screen.getByRole('link', { name: 'cycles.detail.back' })).toBeInTheDocument();
  });

  it('asks before rolling over', () => {
    fireEvent.click(screen.getByRole('button', { name: 'cycles.detail.rollOver' }));
    expect(gql).not.toHaveBeenCalled();
    expect(screen.getByText('cycles.detail.rolloverConfirm')).toBeInTheDocument();
  });
});
