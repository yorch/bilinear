import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_WORKFLOW_STATES, TEST_ISSUE, TEST_TEAM } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import { updateEffectsIdle } from './issue-update';
import {
  TRIAGE_REVERT_WINDOW_MS,
  TriageCrossOrgError,
  TriageDuplicateSelfError,
  TriageInvalidAssigneeError,
  TriageInvalidTargetStateError,
  TriageIssueNotFoundError,
  TriageNotEnabledError,
  TriageNotInQueueError,
  TriageNotRevertableError,
  TriageService,
  TriageSnoozeInvalidDateError,
  triageDecisionAutomation,
} from './triage.service';

const TRIAGE_STATE = {
  archivedAt: null,
  color: '#e2e2e2',
  createdAt: new Date('2026-01-15T00:00:00Z'),
  description: null,
  id: '00000000-0000-0000-0000-000000000299',
  name: 'Triage',
  position: 0,
  teamId: TEST_TEAM.id,
  type: 'triage',
  updatedAt: new Date('2026-01-15T00:00:00Z'),
};

const CANCELED_STATE = DEFAULT_WORKFLOW_STATES[4]; // type: 'canceled'

const TRIAGE_ISSUE = { ...TEST_ISSUE, stateId: TRIAGE_STATE.id };

describe('TriageService', () => {
  let prisma: MockPrismaClient;
  let service: TriageService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new TriageService(prisma as never);
  });

  describe('getQueue', () => {
    it('returns empty list when team has no triage state', async () => {
      prisma.workflowState.findFirst.mockResolvedValue(null);
      const result = await service.getQueue(TEST_TEAM.id);
      expect(result).toEqual([]);
      expect(prisma.issue.findMany).not.toHaveBeenCalled();
    });

    it('returns issues in the triage state, excluding snoozed-and-future', async () => {
      prisma.workflowState.findFirst.mockResolvedValue({ id: TRIAGE_STATE.id });
      prisma.issue.findMany.mockResolvedValue([TRIAGE_ISSUE]);
      const result = await service.getQueue(TEST_TEAM.id);
      expect(result).toEqual([TRIAGE_ISSUE]);
      expect(prisma.issue.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ stateId: TRIAGE_STATE.id }),
        }),
      );
    });
  });

  /**
   * The issue update path, run the way `IssueService.update` runs it: the CAS
   * hook on the locked row first, then the write, then the transaction hook.
   */
  function fakeDeps(locked: Record<string, unknown> = TRIAGE_ISSUE) {
    let id = 0;
    const recordSyncAction = vi.fn(async (..._args: unknown[]) => ({ id: BigInt(++id) }));
    const publish = vi.fn();
    const update = vi.fn(
      async (
        issueId: string,
        input: object,
        txHook: (tx: unknown, written: object) => Promise<void>,
        opts: { authorize: (current: unknown) => Promise<void> },
      ) => {
        await opts.authorize(locked);
        const issue = { ...locked, ...input, id: issueId };
        await txHook(prisma, { cascaded: [], issue });
        return { changes: [{ after: issue, before: locked }], issue };
      },
    );
    prisma.issue.update.mockImplementation(async ({ data }: { data: object }) => ({ ...data }));
    return {
      deps: { issue: { update }, sync: { publish, recordSyncAction } } as never,
      publish,
      recordSyncAction,
      update,
    };
  }

  const pinned = () => prisma.issue.update.mock.calls[0][0].data;

  function armStates(target: object) {
    prisma.workflowState.findFirst
      .mockResolvedValueOnce({ id: TRIAGE_STATE.id })
      .mockResolvedValueOnce(target);
  }

  describe('accept', () => {
    beforeEach(() => {
      prisma.issue.findUnique.mockResolvedValue(TRIAGE_ISSUE);
    });

    const target = { id: 'target-state', teamId: TRIAGE_ISSUE.teamId, type: 'backlog' };

    it('moves the issue through the issue update path and stamps triagedAt', async () => {
      armStates(target);
      const { deps, publish, update } = fakeDeps();

      const out = await service.accept(deps, TRIAGE_ISSUE.id, {
        priority: 2,
        stateId: 'target-state',
      });

      expect(update.mock.calls[0][1]).toEqual({ priority: 2, stateId: 'target-state' });
      expect(out.issue.triagedAt).toBeInstanceOf(Date);
      expect(out.changes[0].after.triagedAt).toBe(out.issue.triagedAt);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('accepts an assignee who is an org member but not on the team', async () => {
      armStates(target);
      prisma.organizationMember.findUnique.mockResolvedValue({ userId: 'colleague' });
      prisma.teamMembership.findUnique.mockResolvedValue(null);
      const { deps, update } = fakeDeps();

      await service.accept(deps, TRIAGE_ISSUE.id, {
        assigneeId: 'colleague',
        stateId: 'target-state',
      });

      expect(update.mock.calls[0][1]).toMatchObject({ assigneeId: 'colleague' });
    });

    it('rejects an assignee outside the organization', async () => {
      armStates(target);
      prisma.organizationMember.findUnique.mockResolvedValue(null);
      const { deps, update } = fakeDeps();

      await expect(
        service.accept(deps, TRIAGE_ISSUE.id, {
          assigneeId: 'outsider',
          stateId: 'target-state',
        }),
      ).rejects.toThrow(TriageInvalidAssigneeError);
      expect(update).not.toHaveBeenCalled();
    });

    it('rejects a triage-type target state', async () => {
      armStates({ ...target, type: 'triage' });
      const { deps, update } = fakeDeps();

      await expect(
        service.accept(deps, TRIAGE_ISSUE.id, { stateId: 'target-state' }),
      ).rejects.toThrow(TriageInvalidTargetStateError);
      expect(update).not.toHaveBeenCalled();
    });

    it('throws TriageNotInQueueError when issue is not in triage state', async () => {
      prisma.issue.findUnique.mockResolvedValue({ ...TEST_ISSUE });
      prisma.workflowState.findFirst.mockResolvedValue({ id: TRIAGE_STATE.id });

      await expect(
        service.accept(fakeDeps().deps, TEST_ISSUE.id, { stateId: 'target-state' }),
      ).rejects.toThrow(TriageNotInQueueError);
    });

    it('throws TriageNotEnabledError when team has no triage state', async () => {
      prisma.workflowState.findFirst.mockResolvedValue(null);

      await expect(
        service.accept(fakeDeps().deps, TRIAGE_ISSUE.id, { stateId: 'target-state' }),
      ).rejects.toThrow(TriageNotEnabledError);
    });

    it('rejects target stateId from a different team', async () => {
      armStates({ id: 'foreign-state', teamId: 'other-team-id' });

      await expect(
        service.accept(fakeDeps().deps, TRIAGE_ISSUE.id, { stateId: 'foreign-state' }),
      ).rejects.toThrow(/same team/);
    });

    it.each([
      ['started', 'startedAt'],
      ['completed', 'completedAt'],
      ['canceled', 'canceledAt'],
      ['backlog', null],
    ] as const)('accepting into a %s state stamps %s and nothing else', async (type, stamped) => {
      const stale = { ...TRIAGE_ISSUE, canceledAt: null, completedAt: null, startedAt: null };
      prisma.issue.findUnique.mockResolvedValue(stale);
      armStates({ ...target, type });

      await service.accept(fakeDeps(stale).deps, TRIAGE_ISSUE.id, { stateId: 'target-state' });

      for (const field of ['startedAt', 'completedAt', 'canceledAt']) {
        expect(pinned()[field]).toEqual(field === stamped ? pinned().triagedAt : null);
      }
    });
  });

  describe('decline', () => {
    beforeEach(() => {
      prisma.issue.findUnique.mockResolvedValue(TRIAGE_ISSUE);
      armStates({ id: CANCELED_STATE.id });
    });

    it('cancels through the update path, without the auto-close cascade', async () => {
      const { deps, recordSyncAction, update } = fakeDeps();

      await service.decline(deps, TRIAGE_ISSUE.id);

      expect(update.mock.calls[0][1]).toEqual({ stateId: CANCELED_STATE.id });
      expect(update.mock.calls[0][3]).toMatchObject({ cascade: false });
      expect(recordSyncAction.mock.calls.map(c => c[4])).toEqual([TRIAGE_ISSUE.id]);
      expect(pinned().canceledAt).toBeInstanceOf(Date);
    });

    it('stamps updatedAt equal to triagedAt so revert can detect later edits', async () => {
      await service.decline(fakeDeps().deps, TRIAGE_ISSUE.id);

      expect(pinned().updatedAt).toBeInstanceOf(Date);
      expect(pinned().updatedAt).toBe(pinned().triagedAt);
    });

    it('throws TriageNotInQueueError when the locked row already left triage', async () => {
      const { deps, publish } = fakeDeps({ ...TRIAGE_ISSUE, stateId: 'elsewhere' });

      await expect(service.decline(deps, TRIAGE_ISSUE.id)).rejects.toThrow(TriageNotInQueueError);
      expect(prisma.issue.update).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });
  });

  describe('markDuplicate', () => {
    it('records the new relation and the issue in the same transaction', async () => {
      const canonical = { ...TEST_ISSUE, id: 'canonical-id' };
      prisma.issue.findUnique.mockResolvedValueOnce(TRIAGE_ISSUE).mockResolvedValueOnce(canonical);
      armStates({ id: CANCELED_STATE.id });
      prisma.issueRelation.findFirst.mockResolvedValue(null);
      prisma.issueRelation.create.mockResolvedValue({ id: 'rel-1' });
      const { deps, recordSyncAction } = fakeDeps();

      const out = await service.markDuplicate(deps, TRIAGE_ISSUE.id, canonical.id);

      expect(recordSyncAction.mock.calls.map(c => c.slice(2, 5))).toEqual([
        ['I', 'IssueRelation', 'rel-1'],
        ['U', 'Issue', TRIAGE_ISSUE.id],
      ]);
      expect(out.syncActions).toHaveLength(2);
    });

    it('rejects self-reference', async () => {
      await expect(
        service.markDuplicate(fakeDeps().deps, TRIAGE_ISSUE.id, TRIAGE_ISSUE.id),
      ).rejects.toThrow(TriageDuplicateSelfError);
    });

    it('rejects cross-org duplicates', async () => {
      const crossOrg = {
        ...TEST_ISSUE,
        id: 'aaaaaaaa-0000-0000-0000-000000000999',
        organizationId: '99999999-0000-0000-0000-000000000000',
      };
      prisma.issue.findUnique.mockResolvedValueOnce(TRIAGE_ISSUE).mockResolvedValueOnce(crossOrg);
      await expect(
        service.markDuplicate(fakeDeps().deps, TRIAGE_ISSUE.id, crossOrg.id),
      ).rejects.toThrow(TriageCrossOrgError);
    });

    it('throws TriageIssueNotFoundError when canonical issue is missing', async () => {
      prisma.issue.findUnique.mockResolvedValueOnce(TRIAGE_ISSUE).mockResolvedValueOnce(null);
      await expect(
        service.markDuplicate(fakeDeps().deps, TRIAGE_ISSUE.id, 'missing'),
      ).rejects.toThrow(TriageIssueNotFoundError);
    });
  });

  describe('triageDecisionAutomation', () => {
    const decidedAt = new Date('2026-12-30T10:00:00Z');
    const decided = { ...TRIAGE_ISSUE, stateId: 'backlog', triagedAt: decidedAt };

    /** Runs one `set_priority` rule against the row as the lock finds it. */
    async function runRule(locked: { id?: string; triagedAt?: Date | null; updatedAt: Date }) {
      const row = { ...decided, ...locked };
      prisma.automationRule.findMany.mockResolvedValue([
        {
          actions: [{ config: { priority: 1 }, type: 'set_priority' }],
          id: 'rule',
          teamId: null,
          triggerType: 'issue_state_changed',
        },
      ]);
      const { deps, recordSyncAction, update } = fakeDeps(row);
      const evaluateForIssues = vi.fn();
      const automation = triageDecisionAutomation(
        prisma as never,
        {
          ...(deps as object),
          automation: { evaluateForIssues },
          issueActivity: { createMany: vi.fn() },
          notification: {
            autoSubscribeMany: vi.fn(),
            createForIssueAssignments: vi.fn(),
            createForStatusChanges: vi.fn(),
          },
          webhook: { dispatchEvents: vi.fn() },
        } as never,
        decided,
      );
      await automation.evaluateForIssues(
        decided.organizationId,
        [{ issue: row as never, type: 'issue_state_changed' }],
        'user',
      );
      await updateEffectsIdle();
      expect(update).toHaveBeenCalledTimes(1);
      return { evaluateForIssues, recordSyncAction, update };
    }

    it('keeps updatedAt on the decision, in the row and in its SyncAction', async () => {
      const { evaluateForIssues, recordSyncAction, update } = await runRule({
        updatedAt: decidedAt,
      });

      expect(prisma.issue.update.mock.calls[0][0].data).toEqual({ updatedAt: decidedAt });
      expect(recordSyncAction).toHaveBeenCalledTimes(1);
      expect(recordSyncAction.mock.calls[0][5]).toMatchObject({
        priority: 1,
        updatedAt: decidedAt,
      });
      expect(update.mock.calls[0][3]).toMatchObject({ cascade: false });
      // A rule's write triggers no rule, even when handed a whole service bundle.
      expect(evaluateForIssues).not.toHaveBeenCalled();
    });

    it.each([
      ['a person edited the issue first', { updatedAt: new Date(decidedAt.getTime() + 1) }],
      ['the decision was already undone', { triagedAt: null, updatedAt: decidedAt }],
    ])('leaves updatedAt alone when %s', async (_name, locked) => {
      const { recordSyncAction } = await runRule(locked);

      expect(prisma.issue.update).not.toHaveBeenCalled();
      expect(recordSyncAction.mock.calls[0][5]).toMatchObject({ updatedAt: locked.updatedAt });
    });
  });

  describe('snooze', () => {
    it('rejects past dates', async () => {
      await expect(
        service.snooze(TRIAGE_ISSUE.id, new Date('2020-01-01'), 'user-id'),
      ).rejects.toThrow(TriageSnoozeInvalidDateError);
    });

    it('updates snoozedUntilAt and snoozedById via atomic CAS', async () => {
      const future = new Date(Date.now() + 60_000);
      prisma.issue.findUnique.mockResolvedValueOnce(TRIAGE_ISSUE).mockResolvedValueOnce({
        ...TRIAGE_ISSUE,
        snoozedById: 'user-id',
        snoozedUntilAt: future,
      });
      prisma.workflowState.findFirst.mockResolvedValue({ id: TRIAGE_STATE.id });
      prisma.issue.updateMany.mockResolvedValue({ count: 1 });

      await service.snooze(TRIAGE_ISSUE.id, future, 'user-id');

      expect(prisma.issue.updateMany).toHaveBeenCalledWith({
        data: { snoozedById: 'user-id', snoozedUntilAt: future },
        where: { id: TRIAGE_ISSUE.id, stateId: TRIAGE_STATE.id },
      });
    });

    it('throws TriageNotInQueueError when issue raced out of triage', async () => {
      const future = new Date(Date.now() + 60_000);
      prisma.issue.findUnique.mockResolvedValue(TRIAGE_ISSUE);
      prisma.workflowState.findFirst.mockResolvedValue({ id: TRIAGE_STATE.id });
      prisma.issue.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.snooze(TRIAGE_ISSUE.id, future, 'user-id')).rejects.toThrow(
        TriageNotInQueueError,
      );
    });
  });

  describe('revert', () => {
    const decidedAt = new Date(Date.now() - 60_000);
    const accepted = {
      ...TEST_ISSUE,
      stateId: 'backlog-state',
      triagedAt: decidedAt,
      updatedAt: decidedAt,
    };

    function arm(issue: unknown, count = 1) {
      prisma.issue.findUnique.mockResolvedValueOnce(issue).mockResolvedValue({
        ...TRIAGE_ISSUE,
        triagedAt: null,
      });
      prisma.workflowState.findFirst.mockResolvedValue({ id: TRIAGE_STATE.id });
      prisma.issue.updateMany.mockResolvedValue({ count });
      prisma.issueRelation.findMany.mockResolvedValue([{ id: 'rel-1' }]);
      prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(prisma));
    }

    it('returns a recently decided issue to the triage state and drops its duplicate relation', async () => {
      arm(accepted);
      const out = await service.revert(TEST_ISSUE.id);
      expect(prisma.issue.updateMany).toHaveBeenCalledWith({
        data: {
          canceledAt: null,
          completedAt: null,
          startedAt: null,
          stateId: TRIAGE_STATE.id,
          triagedAt: null,
        },
        // CAS on the decision being undone: a later decision must win.
        where: {
          id: TEST_ISSUE.id,
          stateId: 'backlog-state',
          triagedAt: decidedAt,
          updatedAt: decidedAt,
        },
      });
      // Only relations stamped with the decision's own timestamp are removed.
      expect(prisma.issueRelation.findMany).toHaveBeenCalledWith({
        select: { id: true },
        where: { createdAt: decidedAt, issueId: TEST_ISSUE.id, type: 'duplicate' },
      });
      expect(prisma.issueRelation.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['rel-1'] } },
      });
      expect(out.removedRelationIds).toEqual(['rel-1']);
    });

    it('drops a startedAt the decision stamped but keeps an older one', async () => {
      arm({ ...accepted, startedAt: decidedAt });
      await service.revert(TEST_ISSUE.id);
      expect(prisma.issue.updateMany.mock.calls[0][0].data.startedAt).toBeNull();

      // Stamped by a rule the decision triggered, a moment later.
      arm({ ...accepted, startedAt: new Date(decidedAt.getTime() + 50) });
      await service.revert(TEST_ISSUE.id);
      expect(prisma.issue.updateMany.mock.calls[1][0].data.startedAt).toBeNull();

      const earlier = new Date(decidedAt.getTime() - 1000);
      arm({ ...accepted, startedAt: earlier });
      await service.revert(TEST_ISSUE.id);
      expect(prisma.issue.updateMany.mock.calls[2][0].data.startedAt).toEqual(earlier);
    });

    it('refuses to undo a decision that was edited afterwards (updatedAt moved past triagedAt)', async () => {
      arm({ ...accepted, updatedAt: new Date(decidedAt.getTime() + 5_000) });
      await expect(service.revert(TEST_ISSUE.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
      expect(prisma.issue.updateMany).not.toHaveBeenCalled();
      expect(prisma.issueRelation.deleteMany).not.toHaveBeenCalled();
    });

    it('refuses an issue that is still in the queue', async () => {
      arm({ ...accepted, stateId: TRIAGE_STATE.id });
      await expect(service.revert(TEST_ISSUE.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
    });

    it('refuses once the undo window has passed', async () => {
      arm({ ...accepted, triagedAt: new Date(Date.now() - TRIAGE_REVERT_WINDOW_MS - 1000) });
      await expect(service.revert(TEST_ISSUE.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
      expect(prisma.issue.updateMany).not.toHaveBeenCalled();
    });

    it('refuses an issue that was never triaged', async () => {
      arm({ ...accepted, triagedAt: null });
      await expect(service.revert(TEST_ISSUE.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
    });

    it('loses the CAS when another decision landed first', async () => {
      arm(accepted, 0);
      await expect(service.revert(TEST_ISSUE.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
      expect(prisma.issueRelation.deleteMany).not.toHaveBeenCalled();
    });
  });
});
