import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const enqueueMock = vi.fn();

vi.mock('@/lib/transaction-queue', () => ({
  // A plain `function` (not an arrow function) so `new TransactionQueue()`
  // in the hook works — arrow functions aren't constructable, which
  // `vi.fn().mockImplementation(() => ...)` would otherwise wrap.
  TransactionQueue: vi.fn().mockImplementation(function TransactionQueueMock() {
    return { enqueue: enqueueMock };
  }),
}));

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}));

const toastErrorMock = vi.fn();
const toastInfoMock = vi.fn();
vi.mock('@/lib/toast', () => ({
  toast: { error: toastErrorMock, info: toastInfoMock },
}));

const offTeams = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/viewer-team-roles', () => ({ isOffTeam: (id: string) => offTeams.has(id) }));

const findByIdMock = vi.fn();
const optimisticUpdateMock = vi.fn();
const applySyncActionMock = vi.fn();
const stateTypes: Record<string, string> = {
  st_cancel: 'canceled',
  st_done: 'completed',
  st_todo: 'unstarted',
};
const stateFindByIdMock = vi.fn((id: string) =>
  stateTypes[id] ? { id, type: stateTypes[id] } : null,
);

vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    issueStore: {
      applySyncAction: applySyncActionMock,
      findById: findByIdMock,
      optimisticUpdate: optimisticUpdateMock,
    },
    teamStore: { findById: () => ({ name: 'Eng' }) },
    workflowStateStore: { findById: stateFindByIdMock },
  }),
}));

// Imported after the mocks above so the hook picks up the mocked modules.
const { useIssueUpdate } = await import('./use-issue-update');

/**
 * A full issue row as `ISSUE_UPDATE_MUTATION` returns it — every column in
 * `ISSUE_FIELDS`. The default reconcile validates this payload before handing it
 * to the store, because the store's apply is a whole-object replace: a partial
 * row would blank every column it omits, so a partial one is rejected rather
 * than applied. See `toIssueSyncRow` in `src/lib/issue-mappers.ts`.
 */
const SERVER_ISSUE = {
  archivedAt: null,
  assigneeId: 'usr_1',
  branchName: null,
  canceledAt: null,
  completedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  creatorId: 'usr_2',
  cycleId: null,
  description: null,
  dueDate: null,
  estimate: null,
  id: '1',
  identifier: 'ENG-1',
  labels: [{ color: 'red', id: 'lbl_1', name: 'bug' }],
  number: 1,
  organizationId: 'org_1',
  parentId: null,
  priority: 2,
  prioritySortOrder: 100,
  projectId: null,
  snoozedById: null,
  snoozedUntilAt: null,
  sortOrder: 50,
  startDate: null,
  startedAt: null,
  stateId: 'st_1',
  teamId: 'team_1',
  title: 'New (server)',
  trashed: false,
  triagedAt: null,
  updatedAt: '2026-01-02T00:00:00.000Z',
};

describe('useIssueUpdate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('default (issueStore-backed) behavior', () => {
    it('snapshots via issueStore.findById and applies the patch via issueStore.optimisticUpdate', () => {
      findByIdMock.mockReturnValue({ id: '1', title: 'Old' });
      const { result } = renderHook(() => useIssueUpdate());

      act(() => {
        result.current('1', { title: 'New' });
      });

      expect(findByIdMock).toHaveBeenCalledWith('1');
      expect(optimisticUpdateMock).toHaveBeenCalledWith('1', { title: 'New' });
      expect(enqueueMock).toHaveBeenCalledTimes(1);
      const [, variables] = enqueueMock.mock.calls[0];
      expect(variables).toEqual({ id: '1', input: { title: 'New' } });
    });

    it('stamps completedAt optimistically when moved to a completed state, and clears it on reopen', () => {
      findByIdMock.mockReturnValue({ id: '1', stateId: 'st_todo' });
      const { result } = renderHook(() => useIssueUpdate());

      act(() => result.current('1', { stateId: 'st_done' }));
      const done = optimisticUpdateMock.mock.calls[0]?.[1] as Record<string, unknown>;
      expect(typeof done.completedAt).toBe('string');
      expect(done.canceledAt).toBeNull();
      // The mutation itself still sends only what the user changed.
      expect(enqueueMock.mock.calls[0]?.[1]).toEqual({ id: '1', input: { stateId: 'st_done' } });

      act(() => result.current('1', { stateId: 'st_todo' }));
      expect(optimisticUpdateMock.mock.calls[1]?.[1]).toMatchObject({
        canceledAt: null,
        completedAt: null,
      });

      act(() => result.current('1', { stateId: 'st_cancel' }));
      const canceled = optimisticUpdateMock.mock.calls[2]?.[1] as Record<string, unknown>;
      expect(typeof canceled.canceledAt).toBe('string');
      expect(canceled.completedAt).toBeNull();
    });

    it('sends the merge base but does not put it on the issue', () => {
      findByIdMock.mockReturnValue({ id: '1' });
      const { result } = renderHook(() => useIssueUpdate());
      const patch = { description: 'new', descriptionBase: 'old' };
      act(() => result.current('1', patch));
      expect(optimisticUpdateMock).toHaveBeenCalledWith('1', { description: 'new' });
      expect(enqueueMock.mock.calls[0][1]).toEqual({ id: '1', input: patch });
    });

    it('keeps the base of a live save for a late delivery', () => {
      findByIdMock.mockReturnValue({ id: '1' });
      const { result } = renderHook(() => useIssueUpdate());
      act(() => result.current('1', { description: 'new', descriptionLateBase: 'old' }));
      expect(optimisticUpdateMock).toHaveBeenCalledWith('1', { description: 'new' });
      const [, variables, , options] = enqueueMock.mock.calls[0];
      expect(variables).toEqual({ id: '1', input: { description: 'new' } });
      expect(options).toEqual({ lateInput: { descriptionBase: 'old' } });
    });

    it('does not touch close timestamps for patches without a state change', () => {
      findByIdMock.mockReturnValue({ id: '1' });
      const { result } = renderHook(() => useIssueUpdate());
      act(() => result.current('1', { title: 'x' }));
      expect(optimisticUpdateMock).toHaveBeenCalledWith('1', { title: 'x' });
    });

    it('reconciles via issueStore.applySyncAction on mutation success', () => {
      findByIdMock.mockReturnValue({ id: '1', title: 'Old' });
      const { result } = renderHook(() => useIssueUpdate());

      act(() => {
        result.current('1', { title: 'New' });
      });

      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onSuccess({ issueUpdate: { issue: SERVER_ISSUE } });

      expect(applySyncActionMock).toHaveBeenCalledWith('U', '1', {
        ...SERVER_ISSUE,
        // Labels are narrowed to ids on the way in — the store holds `labelIds`.
        labels: [{ id: 'lbl_1' }],
      });
    });

    it('tells the user which labels a team move dropped', () => {
      findByIdMock.mockReturnValue({ id: '1', teamId: 'team_1' });
      const { result } = renderHook(() => useIssueUpdate());
      act(() => result.current('1', { teamId: 'team_2' }));
      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onSuccess({
        issueUpdate: { droppedLabelNames: ['eng-only', 'infra'], issue: SERVER_ISSUE },
      });
      expect(toastInfoMock).toHaveBeenCalledWith(
        'issues.labelsDroppedOnMove:{"count":2,"labels":"eng-only, infra"}',
      );
    });

    it('stays silent when no labels were dropped', () => {
      findByIdMock.mockReturnValue({ id: '1' });
      const { result } = renderHook(() => useIssueUpdate());
      act(() => result.current('1', { title: 'x' }));
      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onSuccess({ issueUpdate: { droppedLabelNames: [], issue: SERVER_ISSUE } });
      expect(toastInfoMock).not.toHaveBeenCalled();
    });

    it('does not reconcile a response that is not a whole issue row', () => {
      // The store's apply replaces the row outright, so forwarding a partial
      // payload would blank every column it omits.
      findByIdMock.mockReturnValue({ id: '1', title: 'Old' });
      const { result } = renderHook(() => useIssueUpdate());

      act(() => {
        result.current('1', { title: 'New' });
      });

      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onSuccess({ issueUpdate: { issue: { id: '1', title: 'New (server)' } } });

      expect(applySyncActionMock).not.toHaveBeenCalled();
    });

    it('toasts and rolls back via issueStore.optimisticUpdate on mutation failure', () => {
      findByIdMock.mockReturnValue({ id: '1', title: 'Old' });
      const { result } = renderHook(() => useIssueUpdate());

      act(() => {
        result.current('1', { title: 'New' });
      });

      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onError(new Error('boom'));

      expect(toastErrorMock).toHaveBeenCalledTimes(1);
      // Called once for the optimistic apply, once more for the rollback.
      expect(optimisticUpdateMock).toHaveBeenCalledTimes(2);
      expect(optimisticUpdateMock).toHaveBeenNthCalledWith(2, '1', { title: 'Old' });
    });

    it('undoes only its own change, and names the issue and the field', () => {
      findByIdMock.mockReturnValue({ id: '1', identifier: 'ENG-…', stateId: 'st_todo' });
      const { result } = renderHook(() => useIssueUpdate());
      act(() => result.current('1', { stateId: 'st_done' }));

      // The create queued before it has been answered since.
      findByIdMock.mockReturnValue({ id: '1', identifier: 'ENG-7', stateId: 'st_done' });
      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onError(new Error('boom'));

      const restored = optimisticUpdateMock.mock.lastCall?.[1];
      expect(restored).toMatchObject({ stateId: 'st_todo' });
      expect(restored).not.toHaveProperty('identifier');
      expect(toastErrorMock).toHaveBeenCalledWith(
        `issues.fieldNotSaved:${JSON.stringify({
          field: 'issueDetail.properties.status',
          identifier: 'ENG-7',
          reason: 'boom',
        })}`,
      );
    });

    it('skips rollback when there was no pre-update snapshot', () => {
      findByIdMock.mockReturnValue(null);
      const { result } = renderHook(() => useIssueUpdate());

      act(() => {
        result.current('1', { title: 'New' });
      });

      const [, , callbacks] = enqueueMock.mock.calls[0];
      callbacks.onError(new Error('boom'));

      expect(optimisticUpdateMock).toHaveBeenCalledTimes(1); // only the initial apply
    });
  });

  describe('injected overrides', () => {
    it('routes snapshot/apply/reconcile through the overrides instead of issueStore', () => {
      const snapshot = vi.fn().mockReturnValue({ id: '1', title: 'Old (local)' });
      const apply = vi.fn();
      const reconcile = vi.fn();

      const { result } = renderHook(() => useIssueUpdate({ apply, reconcile, snapshot }));

      act(() => {
        result.current('1', { title: 'New (local)' });
      });

      expect(snapshot).toHaveBeenCalledWith('1');
      expect(apply).toHaveBeenCalledWith('1', { title: 'New (local)' });
      expect(optimisticUpdateMock).not.toHaveBeenCalled();

      const [, , callbacks] = enqueueMock.mock.calls[0];

      callbacks.onSuccess({ issueUpdate: { issue: { id: '1', title: 'New (server)' } } });
      expect(reconcile).toHaveBeenCalledWith('1', { id: '1', title: 'New (server)' });
      expect(applySyncActionMock).not.toHaveBeenCalled();

      callbacks.onError(new Error('boom'));
      expect(apply).toHaveBeenLastCalledWith('1', { title: 'Old (local)' });
      expect(toastErrorMock).toHaveBeenCalledTimes(1);
      expect(optimisticUpdateMock).not.toHaveBeenCalled();
    });

    it('falls back to the default for any override left unspecified (partial override)', () => {
      const apply = vi.fn();
      findByIdMock.mockReturnValue({ id: '1', title: 'Old' });

      const { result } = renderHook(() => useIssueUpdate({ apply }));

      act(() => {
        result.current('1', { title: 'New' });
      });

      // apply came from the override...
      expect(apply).toHaveBeenCalledWith('1', { title: 'New' });
      // ...but snapshot still fell back to the default issueStore-backed one.
      expect(findByIdMock).toHaveBeenCalledWith('1');
      expect(optimisticUpdateMock).not.toHaveBeenCalled();
    });
  });
});

describe('useIssueUpdate outside the team', () => {
  it('says why instead of showing a change that would snap back', () => {
    enqueueMock.mockClear();
    optimisticUpdateMock.mockClear();
    toastErrorMock.mockClear();
    offTeams.add('team-off');
    findByIdMock.mockReturnValue({ id: 'i1', teamId: 'team-off' });
    const { result } = renderHook(() => useIssueUpdate());
    act(() => result.current('i1', { priority: 1 }));
    expect(optimisticUpdateMock).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith('issues.joinTeamToEdit:{"team":"Eng"}');
    offTeams.clear();
  });
});
