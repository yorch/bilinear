import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStubConfig } from '../../test/config-mock';
import { TEST_ORG, TEST_TEAM } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  CycleInvalidDatesError,
  CycleNotFoundError,
  CycleOverlapError,
  CycleService,
} from './cycle.service';

const TEST_CYCLE = {
  archivedAt: null,
  carriedIssueIds: [] as string[],
  carryoverCount: 0,
  completedAt: null,
  completionSnapshot: null,
  createdAt: new Date('2026-03-01T00:00:00Z'),
  description: null,
  endsAt: new Date('2026-03-15T00:00:00Z'),
  id: '00000000-0000-0000-0000-000000000600',
  name: 'Sprint 1',
  number: 1,
  organizationId: '00000000-0000-0000-0000-000000000001',
  startsAt: new Date('2026-03-01T00:00:00Z'),
  teamId: '00000000-0000-0000-0000-000000000100',
  updatedAt: new Date('2026-03-01T00:00:00Z'),
};

describe('CycleService', () => {
  let prisma: MockPrismaClient;
  let service: CycleService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new CycleService(prisma as never);
  });

  describe('create', () => {
    it('creates a cycle with correct number', async () => {
      // findFirst for overlap check returns null (no overlap)
      prisma.cycle.findFirst.mockResolvedValueOnce(null);
      // findFirst for last cycle number
      prisma.cycle.findFirst.mockResolvedValueOnce({ number: 3 });
      prisma.cycle.create.mockResolvedValue(TEST_CYCLE);

      const result = await service.create(TEST_ORG.id, {
        endsAt: '2026-03-15T00:00:00Z',
        startsAt: '2026-03-01T00:00:00Z',
        teamId: TEST_TEAM.id,
      });

      expect(result).toEqual(TEST_CYCLE);
      expect(prisma.cycle.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            number: 4,
            organizationId: TEST_ORG.id,
            teamId: TEST_TEAM.id,
          }),
        }),
      );
    });

    it('throws CycleOverlapError when dates overlap', async () => {
      // findFirst for overlap check returns an existing cycle
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE);

      await expect(
        service.create(TEST_ORG.id, {
          endsAt: '2026-03-10T00:00:00Z',
          startsAt: '2026-03-05T00:00:00Z',
          teamId: TEST_TEAM.id,
        }),
      ).rejects.toThrow(CycleOverlapError);
    });

    it('throws CycleInvalidDatesError when end <= start', async () => {
      await expect(
        service.create(TEST_ORG.id, {
          endsAt: '2026-03-01T00:00:00Z',
          startsAt: '2026-03-15T00:00:00Z',
          teamId: TEST_TEAM.id,
        }),
      ).rejects.toThrow(CycleInvalidDatesError);
    });
  });

  describe('update', () => {
    it('updates cycle name and description', async () => {
      const updated = {
        ...TEST_CYCLE,
        description: 'Updated desc',
        name: 'Sprint 1 Updated',
      };
      prisma.cycle.update.mockResolvedValue(updated);

      const result = await service.update(TEST_CYCLE.id, {
        description: 'Updated desc',
        name: 'Sprint 1 Updated',
      });

      expect(result).toEqual(updated);
      expect(prisma.cycle.update).toHaveBeenCalledWith({
        data: { description: 'Updated desc', name: 'Sprint 1 Updated' },
        where: { id: TEST_CYCLE.id },
      });
    });

    it('checks for overlap on date changes', async () => {
      prisma.cycle.findUnique.mockResolvedValue(TEST_CYCLE);
      // findFirst for overlap check returns an existing cycle
      prisma.cycle.findFirst.mockResolvedValue({
        ...TEST_CYCLE,
        id: 'other-cycle',
      });

      await expect(
        service.update(TEST_CYCLE.id, {
          endsAt: '2026-04-01T00:00:00Z',
          startsAt: '2026-03-10T00:00:00Z',
        }),
      ).rejects.toThrow(CycleOverlapError);
    });
  });

  describe('unarchive', () => {
    const ARCHIVED = { ...TEST_CYCLE, archivedAt: new Date('2026-03-20T00:00:00Z') };

    it('clears archivedAt when the range is free', async () => {
      prisma.cycle.findUnique.mockResolvedValue(ARCHIVED);
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.update.mockResolvedValue({ ...TEST_CYCLE, archivedAt: null });

      const result = await service.unarchive(TEST_CYCLE.id);
      expect(result.archivedAt).toBeNull();
      expect(prisma.cycle.update).toHaveBeenCalledWith({
        data: { archivedAt: null },
        where: { id: TEST_CYCLE.id },
      });
    });

    it('runs the same overlap query as create/update (active, not self, same team, range)', async () => {
      prisma.cycle.findUnique.mockResolvedValue(ARCHIVED);
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.update.mockResolvedValue(TEST_CYCLE);

      await service.unarchive(TEST_CYCLE.id);

      expect(prisma.cycle.findFirst).toHaveBeenCalledWith({
        where: {
          archivedAt: null,
          endsAt: { gt: ARCHIVED.startsAt },
          id: { not: TEST_CYCLE.id },
          startsAt: { lt: ARCHIVED.endsAt },
          teamId: ARCHIVED.teamId,
        },
      });
    });

    it('refuses with CycleOverlapError when an active cycle took the dates', async () => {
      prisma.cycle.findUnique.mockResolvedValue(ARCHIVED);
      prisma.cycle.findFirst.mockResolvedValue({ ...TEST_CYCLE, id: 'other' });

      await expect(service.unarchive(TEST_CYCLE.id)).rejects.toThrow(CycleOverlapError);
      expect(prisma.cycle.update).not.toHaveBeenCalled();
    });

    it('throws CycleNotFoundError for an unknown id', async () => {
      prisma.cycle.findUnique.mockResolvedValue(null);
      await expect(service.unarchive('nope')).rejects.toThrow(CycleNotFoundError);
    });
  });

  describe('archive', () => {
    it('sets archivedAt', async () => {
      const now = new Date();
      prisma.cycle.update.mockResolvedValue({
        ...TEST_CYCLE,
        archivedAt: now,
      });

      const result = await service.archive(TEST_CYCLE.id);
      expect(result.archivedAt).not.toBeNull();
      expect(prisma.cycle.update).toHaveBeenCalledWith({
        data: { archivedAt: expect.any(Date) },
        where: { id: TEST_CYCLE.id },
      });
    });
  });

  describe('delete', () => {
    it('unassigns issues, deletes cycle, and returns affected issue ids', async () => {
      prisma.issue.findMany.mockResolvedValue([{ id: 'i-1' }, { id: 'i-2' }]);
      prisma.issue.updateMany.mockResolvedValue({ count: 2 });
      prisma.cycle.delete.mockResolvedValue(TEST_CYCLE);

      const result = await service.delete(TEST_CYCLE.id);

      expect(prisma.issue.updateMany).toHaveBeenCalledWith({
        data: { addedToCycleAt: null, cycleId: null },
        where: { cycleId: TEST_CYCLE.id },
      });
      expect(prisma.cycle.delete).toHaveBeenCalledWith({
        where: { id: TEST_CYCLE.id },
      });
      expect(result.unassignedIssueIds).toEqual(['i-1', 'i-2']);
    });
  });

  describe('findByTeamId', () => {
    it('returns cycles for team', async () => {
      prisma.cycle.findMany.mockResolvedValue([TEST_CYCLE]);

      const result = await service.findByTeamId(TEST_TEAM.id);

      expect(result).toEqual([TEST_CYCLE]);
      expect(prisma.cycle.findMany).toHaveBeenCalledWith({
        orderBy: { startsAt: 'desc' },
        where: { archivedAt: null, teamId: TEST_TEAM.id },
      });
    });
  });

  describe('getActiveCycle', () => {
    it('returns current active cycle', async () => {
      prisma.cycle.findFirst.mockResolvedValue(TEST_CYCLE);

      const result = await service.getActiveCycle(TEST_TEAM.id);

      expect(result).toEqual(TEST_CYCLE);
      expect(prisma.cycle.findFirst).toHaveBeenCalledWith({
        where: {
          archivedAt: null,
          completedAt: null,
          endsAt: { gt: expect.any(Date) },
          startsAt: { lte: expect.any(Date) },
          teamId: TEST_TEAM.id,
        },
      });
    });
  });

  describe('addIssueToCycle', () => {
    it('updates issue with cycleId', async () => {
      const issueId = '00000000-0000-0000-0000-000000000400';
      prisma.issue.update.mockResolvedValue({
        cycleId: TEST_CYCLE.id,
        id: issueId,
      });

      await service.addIssueToCycle(TEST_CYCLE.id, issueId, TEST_CYCLE.teamId, TEST_CYCLE.teamId);

      expect(prisma.issue.update).toHaveBeenCalledWith({
        data: { addedToCycleAt: expect.any(Date), cycleId: TEST_CYCLE.id },
        where: { id: issueId },
      });
    });

    it('throws CycleCrossTeamError when teams differ', async () => {
      await expect(
        service.addIssueToCycle(
          TEST_CYCLE.id,
          '00000000-0000-0000-0000-000000000400',
          TEST_CYCLE.teamId,
          '00000000-0000-0000-0000-000000000099',
        ),
      ).rejects.toThrow('Issue and cycle belong to different teams');
    });
  });

  describe('rollover', () => {
    const NEXT_CYCLE = {
      ...TEST_CYCLE,
      endsAt: new Date('2026-03-30T00:00:00Z'),
      id: '00000000-0000-0000-0000-000000000601',
      number: 2,
      startsAt: new Date('2026-03-16T00:00:00Z'),
    };

    beforeEach(() => {
      prisma.cycle.findUnique.mockResolvedValue(TEST_CYCLE);
    });

    it('records the statistics before the unfinished issues leave', async () => {
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE).mockResolvedValueOnce({
        ...NEXT_CYCLE,
        carriedIssueIds: ['i2'],
      });
      prisma.issue.findMany.mockResolvedValue([
        { completedAt: TEST_CYCLE.startsAt, estimate: 3, id: 'i1', state: { type: 'completed' } },
        { completedAt: null, estimate: 5, id: 'i2', state: { type: 'started' } },
        { completedAt: null, estimate: null, id: 'i3', state: { type: 'started' } },
      ]);

      await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

      const [record, destination] = prisma.cycle.update.mock.calls.map(([args]) => args.data);
      expect(record.completionSnapshot).toMatchObject({
        completed: 1,
        completedPoints: 3,
        resolved: 1,
        scope: 3,
      });
      expect(record.completionSnapshot.burndown).toHaveLength(14);
      expect(prisma.cycle.update.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.issue.updateMany.mock.invocationCallOrder[0],
      );
      // i2 was carried in once already, so only i3 is new.
      expect(destination).toEqual({
        carriedIssueIds: { push: ['i3'] },
        carryoverCount: { increment: 1 },
      });
    });

    it('keeps the first record and completion date when rolled over again', async () => {
      const completedAt = new Date('2026-03-15T00:00:00Z');
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE).mockResolvedValueOnce(null);
      prisma.cycle.findUnique.mockResolvedValue({
        ...TEST_CYCLE,
        completedAt,
        completionSnapshot: { scope: 9 },
      });
      prisma.issue.findMany.mockResolvedValue([]);

      await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

      expect(prisma.cycle.update).toHaveBeenCalledWith({
        data: { completedAt },
        where: { id: TEST_CYCLE.id },
      });
    });

    it('throws CycleNotFoundError when cycle not in org', async () => {
      prisma.cycle.findFirst.mockResolvedValue(null);

      await expect(service.rollover('wrong-org-id', TEST_CYCLE.id)).rejects.toThrow(
        CycleNotFoundError,
      );
    });

    it('marks cycle completed and moves incomplete issues to next cycle', async () => {
      const issueId = '00000000-0000-0000-0000-000000000400';
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE); // org scope check
      prisma.cycle.update.mockResolvedValue({
        ...TEST_CYCLE,
        completedAt: new Date(),
      });
      prisma.issue.findMany.mockResolvedValue([
        {
          archivedAt: null,
          id: issueId,
          state: { type: 'started' },
          trashed: false,
        },
      ]);
      prisma.cycle.findFirst.mockResolvedValueOnce(NEXT_CYCLE); // next upcoming
      prisma.issue.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

      expect(result.movedCount).toBe(1);
      expect(result.movedIssueIds).toEqual([issueId]);
      expect(result.nextCycleId).toBe(NEXT_CYCLE.id);
      expect(prisma.issue.updateMany).toHaveBeenCalledWith({
        data: { addedToCycleAt: expect.any(Date), cycleId: NEXT_CYCLE.id },
        where: { id: { in: [issueId] } },
      });
    });

    it('unassigns issues when no next cycle exists', async () => {
      const issueId = '00000000-0000-0000-0000-000000000400';
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE); // org scope check
      prisma.cycle.update.mockResolvedValue({
        ...TEST_CYCLE,
        completedAt: new Date(),
      });
      prisma.issue.findMany.mockResolvedValue([
        {
          archivedAt: null,
          id: issueId,
          state: { type: 'backlog' },
          trashed: false,
        },
      ]);
      prisma.cycle.findFirst.mockResolvedValueOnce(null); // no next cycle
      prisma.issue.updateMany.mockResolvedValue({ count: 1 });

      const result = await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

      expect(result.movedCount).toBe(1);
      expect(result.nextCycleId).toBeNull();
      expect(prisma.issue.updateMany).toHaveBeenCalledWith({
        data: { addedToCycleAt: null, cycleId: null },
        where: { id: { in: [issueId] } },
      });
    });

    it('does not move already-completed or canceled issues', async () => {
      prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE);
      prisma.cycle.update.mockResolvedValue({
        ...TEST_CYCLE,
        completedAt: new Date(),
      });
      prisma.issue.findMany.mockResolvedValue([
        { id: 'i1', state: { type: 'completed' } },
        { id: 'i2', state: { type: 'canceled' } },
      ]);
      prisma.cycle.findFirst.mockResolvedValueOnce(NEXT_CYCLE);

      const result = await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

      expect(result.movedCount).toBe(0);
      expect(result.movedIssueIds).toEqual([]);
      expect(prisma.issue.updateMany).not.toHaveBeenCalled();
    });

    it('picks the contiguous next cycle (already started) when the sweep runs just after endsAt', async () => {
      // The completed cycle ends 2026-03-15; the sweep fires slightly
      // after that, by which point the contiguous next cycle (which also
      // starts 03-15) has ALREADY started. The old `startsAt: { gte: now }`
      // filter would have excluded it entirely, jumping carryover issues
      // ahead a cycle (or unassigning them if none started later).
      const now = new Date('2026-03-15T00:00:05Z');
      vi.useFakeTimers();
      vi.setSystemTime(now);

      try {
        const CONTIGUOUS_NEXT_CYCLE = {
          ...TEST_CYCLE,
          endsAt: new Date('2026-03-29T00:00:00Z'),
          id: '00000000-0000-0000-0000-000000000602',
          number: 2,
          startsAt: new Date('2026-03-15T00:00:00Z'),
        };

        const issueId = '00000000-0000-0000-0000-000000000400';
        prisma.cycle.findFirst.mockResolvedValueOnce(TEST_CYCLE); // org scope check
        prisma.cycle.update.mockResolvedValue({ ...TEST_CYCLE, completedAt: new Date() });
        prisma.issue.findMany.mockResolvedValue([
          { archivedAt: null, id: issueId, state: { type: 'started' }, trashed: false },
        ]);
        prisma.cycle.findFirst.mockResolvedValueOnce(CONTIGUOUS_NEXT_CYCLE); // next-cycle lookup
        prisma.issue.updateMany.mockResolvedValue({ count: 1 });

        const result = await service.rollover(TEST_ORG.id, TEST_CYCLE.id);

        expect(result.nextCycleId).toBe(CONTIGUOUS_NEXT_CYCLE.id);
        // Assert the query shape, not just that the mock happened to
        // return the row handed to it: the lookup must filter on
        // `endsAt: { gt: now }` (the codebase's exclusive-endsAt
        // convention), NOT `startsAt: { gte: now }` — the latter would
        // exclude a cycle that has already started.
        const nextCycleCall = prisma.cycle.findFirst.mock.calls[1][0] as {
          where: Record<string, unknown>;
        };
        expect(nextCycleCall.where).toEqual({
          archivedAt: null,
          endsAt: { gt: now },
          id: { not: TEST_CYCLE.id },
          organizationId: TEST_ORG.id,
          teamId: TEST_CYCLE.teamId,
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('processDueRollovers', () => {
    const DUE = { id: TEST_CYCLE.id, organizationId: TEST_ORG.id, teamId: TEST_TEAM.id };
    const ISSUE_ID = '00000000-0000-0000-0000-000000000400';

    it('rolls over every due cycle and emits Cycle + Issue SyncActions itself', async () => {
      const sync = { createSyncAction: vi.fn().mockResolvedValue({ id: BigInt(1) }) };
      service = new CycleService(prisma as never, undefined, { sync });
      const rollover = vi
        .spyOn(service, 'rollover')
        .mockResolvedValue({ movedCount: 1, movedIssueIds: [ISSUE_ID], nextCycleId: 'next' });
      prisma.cycle.findMany.mockResolvedValue([DUE]);
      const next = { ...TEST_CYCLE, carryoverCount: 1, id: 'next' };
      prisma.cycle.findUnique.mockImplementation(({ where }) =>
        Promise.resolve(where.id === 'next' ? next : TEST_CYCLE),
      );
      prisma.issue.findMany.mockResolvedValue([{ id: ISSUE_ID, title: 'moved' }]);

      const results = await service.processDueRollovers();

      expect(rollover).toHaveBeenCalledWith(TEST_ORG.id, TEST_CYCLE.id);
      expect(results).toEqual([
        { cycleId: TEST_CYCLE.id, movedIssueIds: [ISSUE_ID], orgId: TEST_ORG.id },
      ]);
      // Full records, not the 2-field select, so clients replace their cache.
      expect(sync.createSyncAction).toHaveBeenCalledWith(
        TEST_ORG.id,
        'U',
        'Cycle',
        TEST_CYCLE.id,
        TEST_CYCLE,
      );
      expect(sync.createSyncAction).toHaveBeenCalledWith(TEST_ORG.id, 'U', 'Issue', ISSUE_ID, {
        id: ISSUE_ID,
        title: 'moved',
      });
      // The receiving cycle's carryoverCount changed too.
      expect(sync.createSyncAction).toHaveBeenCalledWith(TEST_ORG.id, 'U', 'Cycle', 'next', next);
      expect(sync.createSyncAction).toHaveBeenCalledTimes(3);
    });

    it('tops up each due team once, before rolling over, and broadcasts the new cycles', async () => {
      const sync = { createSyncAction: vi.fn().mockResolvedValue({ id: BigInt(1) }) };
      service = new CycleService(prisma as never, undefined, { sync });
      const topUp = vi
        .spyOn(service, 'autoCreateUpcomingCycles')
        .mockResolvedValue([{ ...TEST_CYCLE, id: 'fresh' }] as never);
      const rollover = vi
        .spyOn(service, 'rollover')
        .mockResolvedValue({ movedCount: 0, movedIssueIds: [], nextCycleId: 'fresh' });
      prisma.cycle.findMany.mockResolvedValue([DUE, { ...DUE, id: 'c-2' }]);
      prisma.cycle.findUnique.mockResolvedValue(TEST_CYCLE);

      await service.processDueRollovers();

      expect(topUp).toHaveBeenCalledTimes(1);
      expect(topUp).toHaveBeenCalledWith(TEST_ORG.id, TEST_TEAM.id);
      expect(topUp.mock.invocationCallOrder[0]).toBeLessThan(rollover.mock.invocationCallOrder[0]);
      expect(sync.createSyncAction).toHaveBeenCalledWith(
        TEST_ORG.id,
        'I',
        'Cycle',
        'fresh',
        expect.objectContaining({ id: 'fresh' }),
      );
    });

    it('still rolls over when the top-up fails', async () => {
      vi.spyOn(service, 'autoCreateUpcomingCycles').mockRejectedValue(new Error('boom'));
      const rollover = vi
        .spyOn(service, 'rollover')
        .mockResolvedValue({ movedCount: 0, movedIssueIds: [], nextCycleId: null });
      prisma.cycle.findMany.mockResolvedValue([DUE]);

      await service.processDueRollovers();

      expect(rollover).toHaveBeenCalledTimes(1);
    });

    it('skips a cycle whose rollover fails and still processes the rest', async () => {
      const sync = { createSyncAction: vi.fn().mockResolvedValue({ id: BigInt(1) }) };
      service = new CycleService(prisma as never, undefined, { sync });
      vi.spyOn(service, 'rollover')
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ movedCount: 0, movedIssueIds: [], nextCycleId: null });
      prisma.cycle.findMany.mockResolvedValue([DUE, { ...DUE, id: 'c-2' }]);
      prisma.cycle.findUnique.mockResolvedValue({ ...TEST_CYCLE, id: 'c-2' });

      const results = await service.processDueRollovers();

      expect(results.map(r => r.cycleId)).toEqual(['c-2']);
      expect(sync.createSyncAction).toHaveBeenCalledTimes(1);
      expect(sync.createSyncAction).toHaveBeenCalledWith(TEST_ORG.id, 'U', 'Cycle', 'c-2', {
        ...TEST_CYCLE,
        id: 'c-2',
      });
      expect(prisma.issue.findMany).not.toHaveBeenCalled();
    });
  });

  describe('getProgressBatch', () => {
    // `groupBy` isn't part of the shared mock model (see
    // src/test/prisma-mock.ts) — added ad hoc here, matching the pattern in
    // project.service.test.ts.
    let issueGroupBy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      issueGroupBy = vi.fn().mockResolvedValue([]);
      (prisma.issue as unknown as { groupBy: typeof issueGroupBy }).groupBy = issueGroupBy;
      prisma.cycle.findMany.mockResolvedValue([]);
    });

    it('answers for a completed cycle from its record, not from what is left in it', async () => {
      prisma.cycle.findMany.mockResolvedValue([
        { completionSnapshot: { resolved: 3, scope: 4 }, id: 'c1' },
      ]);
      issueGroupBy.mockResolvedValue([{ _count: 3, cycleId: 'c1' }]);

      const result = await service.getProgressBatch(['c1']);

      expect(result.get('c1')).toEqual({ progress: 0.75, scope: 4 });
    });

    it('returns an empty map without querying when given no ids', async () => {
      const result = await service.getProgressBatch([]);

      expect(result).toEqual(new Map());
      expect(issueGroupBy).not.toHaveBeenCalled();
    });

    it('computes per-cycle progress from two batched groupBy queries', async () => {
      issueGroupBy
        .mockResolvedValueOnce([
          { _count: 4, cycleId: 'c1' },
          { _count: 2, cycleId: 'c2' },
        ])
        .mockResolvedValueOnce([
          { _count: 1, cycleId: 'c1' },
          { _count: 2, cycleId: 'c2' },
        ]);

      const result = await service.getProgressBatch(['c1', 'c2']);

      expect(result).toEqual(
        new Map([
          ['c1', { progress: 0.25, scope: 4 }],
          ['c2', { progress: 1, scope: 2 }],
        ]),
      );
      expect(issueGroupBy).toHaveBeenCalledTimes(2);
    });

    it('counts canceled issues as done, not just completed ones', async () => {
      // The distinction that makes this differ from the project path: a
      // canceled issue is resolved and must leave the remaining work, but it
      // never gets a `completedAt` stamp.
      await service.getProgressBatch(['c1']);

      // Auto-archived issues still count: tidying up must not rewrite history.
      const COUNTED = [{ archivedAt: null }, { autoArchivedAt: { not: null } }];
      expect(issueGroupBy).toHaveBeenNthCalledWith(1, {
        _count: true,
        by: ['cycleId'],
        where: { cycleId: { in: ['c1'] }, OR: COUNTED, trashed: false },
      });
      expect(issueGroupBy).toHaveBeenNthCalledWith(2, {
        _count: true,
        by: ['cycleId'],
        where: {
          cycleId: { in: ['c1'] },
          OR: COUNTED,
          state: { type: { in: ['completed', 'canceled'] } },
          trashed: false,
        },
      });
    });

    it('returns a zero entry for a cycle with no issues, so the loader cannot misalign', async () => {
      issueGroupBy
        .mockResolvedValueOnce([{ _count: 2, cycleId: 'c1' }])
        .mockResolvedValueOnce([{ _count: 2, cycleId: 'c1' }]);

      const result = await service.getProgressBatch(['c1', 'empty']);

      expect(result.get('empty')).toEqual({ progress: 0, scope: 0 });
      expect(result.size).toBe(2);
    });
  });

  describe('getVelocity', () => {
    it('returns average and per-cycle completed issue counts', async () => {
      const cycle1 = { ...TEST_CYCLE, id: 'c1', number: 1 };
      const cycle2 = { ...TEST_CYCLE, id: 'c2', number: 2 };
      const cycle3 = { ...TEST_CYCLE, id: 'c3', number: 3 };
      // The query is newest-first so `take` keeps the latest ones.
      prisma.cycle.findMany.mockResolvedValue([cycle3, cycle2, cycle1]);
      // One aggregate over all cycles in the window, not a findMany per
      // cycle. c3 has no completed issues so it gets no group at all.
      prisma.issue.groupBy.mockResolvedValue([
        { _count: { _all: 4 }, _sum: { estimate: 4 }, cycleId: 'c1' },
        { _count: { _all: 6 }, _sum: { estimate: 8 }, cycleId: 'c2' },
      ]);

      const result = await service.getVelocity(TEST_TEAM.id, 8);

      expect(prisma.issue.groupBy).toHaveBeenCalledTimes(1);
      expect(prisma.issue.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['cycleId'],
          where: expect.objectContaining({
            cycleId: { in: expect.arrayContaining(['c1', 'c2', 'c3']) },
          }),
        }),
      );
      expect(prisma.issue.findMany).not.toHaveBeenCalled();
      expect(result.averageIssues).toBe(3.3);
      // Oldest first: the chart plots left to right.
      expect(result.cycles).toEqual([
        { completedIssues: 4, completedPoints: 4, cycleId: 'c1', cycleNumber: 1 },
        { completedIssues: 6, completedPoints: 8, cycleId: 'c2', cycleNumber: 2 },
        { completedIssues: 0, completedPoints: 0, cycleId: 'c3', cycleNumber: 3 },
      ]);
    });

    it('caps the cycle window at the requested count', async () => {
      prisma.cycle.findMany.mockResolvedValue([]);

      await service.getVelocity(TEST_TEAM.id);

      expect(prisma.cycle.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 8 }));
      expect(prisma.issue.groupBy).not.toHaveBeenCalled();
    });

    it('returns zero average when no completed cycles', async () => {
      prisma.cycle.findMany.mockResolvedValue([]);

      const result = await service.getVelocity(TEST_TEAM.id);

      expect(result.averageIssues).toBe(0);
      expect(result.cycles).toEqual([]);
    });
  });

  describe('getBurndown', () => {
    it('returns empty array when cycle not found', async () => {
      prisma.cycle.findUnique.mockResolvedValue(null);

      const result = await service.getBurndown('nonexistent');
      expect(result).toEqual([]);
    });

    it('returns empty array when cycle has no issues', async () => {
      prisma.cycle.findUnique.mockResolvedValue(TEST_CYCLE);
      prisma.issue.findMany.mockResolvedValue([]);

      const result = await service.getBurndown(TEST_CYCLE.id);
      expect(result).toEqual([]);
    });

    it('answers from the record once the cycle is completed', async () => {
      const burndown = [{ completed: 1, date: '2026-03-01', remaining: 2, scope: 3 }];
      prisma.cycle.findUnique.mockResolvedValue({
        ...TEST_CYCLE,
        completionSnapshot: { burndown, scope: 3 },
      });

      expect(await service.getBurndown(TEST_CYCLE.id)).toEqual(burndown);
      expect(prisma.issue.findMany).not.toHaveBeenCalled();
    });

    it('produces day-by-day burndown points', async () => {
      const start = new Date('2026-03-01T00:00:00Z');
      const end = new Date('2026-03-03T00:00:00Z'); // 2-day cycle for brevity
      const cycle = { ...TEST_CYCLE, endsAt: end, startsAt: start };
      prisma.cycle.findUnique.mockResolvedValue(cycle);
      prisma.issue.findMany.mockResolvedValue([
        {
          addedToCycleAt: null,
          completedAt: new Date('2026-03-01T12:00:00Z'),
          id: 'i1',
          state: { type: 'completed' },
        },
        { addedToCycleAt: null, completedAt: null, id: 'i2', state: { type: 'started' } },
      ]);

      const result = await service.getBurndown(TEST_CYCLE.id);

      // Expect a data point for each day from start up to min(end, now)
      expect(result.length).toBeGreaterThan(0);
      expect(result[0].date).toBe('2026-03-01');
      // After day 1: 1 issue completed, 1 remaining, scope = 2
      const day1 = result.find(p => p.date === '2026-03-01');
      expect(day1?.completed).toBe(1);
      expect(day1?.remaining).toBe(1);
      expect(day1?.scope).toBe(2);
    });
  });

  it('getBurndown: a canceled issue leaves remaining without counting as completed', async () => {
    prisma.cycle.findUnique.mockResolvedValue({
      ...TEST_CYCLE,
      endsAt: new Date('2026-03-03T00:00:00Z'),
      startsAt: new Date('2026-03-01T00:00:00Z'),
    });
    prisma.issue.findMany.mockResolvedValue([
      {
        addedToCycleAt: null,
        canceledAt: null,
        completedAt: new Date('2026-03-01T12:00:00Z'),
        state: { type: 'completed' },
      },
      {
        addedToCycleAt: null,
        canceledAt: new Date('2026-03-02T12:00:00Z'),
        completedAt: null,
        state: { type: 'canceled' },
      },
    ]);

    const points = await service.getBurndown(TEST_CYCLE.id);

    expect(points[0]).toMatchObject({ completed: 1, remaining: 1, scope: 2 });
    expect(points[1]).toMatchObject({ completed: 1, remaining: 0, scope: 2 });
  });

  describe('getBurndown scope creep', () => {
    const start = new Date('2026-03-01T00:00:00Z');
    const cycle = { ...TEST_CYCLE, endsAt: new Date('2026-03-04T00:00:00Z'), startsAt: start };

    it('counts a planning-time addedToCycleAt stamp as day-one scope, not an addition', async () => {
      prisma.cycle.findUnique.mockResolvedValue(cycle);
      prisma.issue.findMany.mockResolvedValue([
        // Assigned while the cycle was still upcoming (before startsAt).
        {
          addedToCycleAt: new Date('2026-02-25T10:00:00Z'),
          completedAt: null,
          id: 'i1',
          state: { type: 'started' },
        },
        {
          addedToCycleAt: new Date('2026-02-26T10:00:00Z'),
          completedAt: null,
          id: 'i2',
          state: { type: 'started' },
        },
        { addedToCycleAt: null, completedAt: null, id: 'i3', state: { type: 'started' } },
      ]);

      const result = await service.getBurndown(TEST_CYCLE.id);

      expect(result.map(p => p.scope)).toEqual([3, 3, 3]);
      expect(result[0].remaining).toBe(3);
    });

    it('steps scope up only on the day a mid-cycle addition arrived', async () => {
      prisma.cycle.findUnique.mockResolvedValue(cycle);
      prisma.issue.findMany.mockResolvedValue([
        {
          addedToCycleAt: new Date('2026-02-25T10:00:00Z'),
          completedAt: null,
          id: 'i1',
          state: { type: 'started' },
        },
        {
          addedToCycleAt: new Date('2026-03-02T09:00:00Z'),
          completedAt: null,
          id: 'i2',
          state: { type: 'started' },
        },
      ]);

      const result = await service.getBurndown(TEST_CYCLE.id);

      expect(result.map(p => [p.date, p.scope])).toEqual([
        ['2026-03-01', 1],
        ['2026-03-02', 2],
        ['2026-03-03', 2],
      ]);
    });

    it('treats a stamp exactly at startsAt as planned (creep is strictly after)', async () => {
      prisma.cycle.findUnique.mockResolvedValue(cycle);
      prisma.issue.findMany.mockResolvedValue([
        {
          addedToCycleAt: new Date(start),
          completedAt: null,
          id: 'i1',
          state: { type: 'started' },
        },
      ]);

      const result = await service.getBurndown(TEST_CYCLE.id);

      expect(result[0].scope).toBe(1);
    });
  });

  describe('autoCreateUpcomingCycles', () => {
    // `upcomingCycleCount` is no longer a Team column — it is the
    // `cycles.upcomingCount` registry knob, resolved at team scope.
    const CYCLES_TEAM = {
      cycleCooldownTime: 0,
      cycleDuration: 2,
      cycleStartDay: 1,
      cyclesEnabled: true,
    };

    it('defaults to the team-configured upcomingCycleCount (no explicit count passed)', async () => {
      prisma.team.findUnique.mockResolvedValue(CYCLES_TEAM);
      prisma.cycle.findFirst.mockResolvedValue(null); // no existing cycles
      prisma.cycle.findMany.mockResolvedValue([]); // no existing upcoming
      prisma.cycle.create.mockImplementation(({ data }) =>
        Promise.resolve({ ...TEST_CYCLE, ...data }),
      );

      const result = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id);

      // Team's upcomingCycleCount default (15) minus 0 existing = 15 created.
      expect(result).toHaveLength(15);
    });

    it('honours a team-configured upcomingCycleCount override', async () => {
      service = new CycleService(prisma as never, createStubConfig({ 'cycles.upcomingCount': 3 }));
      prisma.team.findUnique.mockResolvedValue(CYCLES_TEAM);
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.findMany.mockResolvedValue([]);
      prisma.cycle.create.mockImplementation(({ data }) =>
        Promise.resolve({ ...TEST_CYCLE, ...data }),
      );

      const result = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id);

      expect(result).toHaveLength(3);
    });

    it('an explicit count argument still overrides the team-configured default', async () => {
      prisma.team.findUnique.mockResolvedValue(CYCLES_TEAM);
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.findMany.mockResolvedValue([]);
      prisma.cycle.create.mockImplementation(({ data }) =>
        Promise.resolve({ ...TEST_CYCLE, ...data }),
      );

      const result = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id, 2);

      expect(result).toHaveLength(2);
    });

    it('aligns the first cycle to the UTC start of the next start day', async () => {
      // Wednesday 23:30 UTC — already Thursday in any TZ east of UTC+1, so
      // local-time day arithmetic would land on a different Monday.
      vi.useFakeTimers({ now: new Date('2026-09-02T23:30:00Z') });
      try {
        prisma.team.findUnique.mockResolvedValue(CYCLES_TEAM);
        prisma.cycle.findFirst.mockResolvedValue(null);
        prisma.cycle.findMany.mockResolvedValue([]);
        prisma.cycle.create.mockImplementation(({ data }) =>
          Promise.resolve({ ...TEST_CYCLE, ...data }),
        );

        const [first, second] = await service.autoCreateUpcomingCycles(
          TEST_ORG.id,
          TEST_TEAM.id,
          2,
        );

        expect(first.startsAt.toISOString()).toBe('2026-09-07T00:00:00.000Z');
        expect(first.endsAt.toISOString()).toBe('2026-09-21T00:00:00.000Z');
        expect(second.startsAt.toISOString()).toBe('2026-09-21T00:00:00.000Z');
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts after the latest cycle even when it is archived (so restore cannot be blocked)', async () => {
      // 2031-01-15 is a Wednesday.
      prisma.team.findUnique.mockResolvedValue({ ...CYCLES_TEAM, cycleStartDay: 3 });
      prisma.cycle.findFirst
        .mockResolvedValueOnce({
          ...TEST_CYCLE,
          archivedAt: new Date(),
          endsAt: new Date('2031-01-15T00:00:00Z'),
        })
        .mockResolvedValue(null); // no concurrent overlap under the lock
      prisma.cycle.findMany.mockResolvedValue([]);
      prisma.cycle.create.mockImplementation(({ data }) =>
        Promise.resolve({ ...TEST_CYCLE, ...data }),
      );

      const [first] = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id, 1);

      expect(first.startsAt.toISOString()).toBe('2031-01-15T00:00:00.000Z');
      expect(prisma.cycle.findFirst).toHaveBeenCalledWith({
        orderBy: { endsAt: 'desc' },
        where: { teamId: TEST_TEAM.id },
      });
    });

    describe('following on from the latest cycle', () => {
      // A Monday.
      const NOW = new Date('2026-09-07T10:00:00Z');

      async function generate(team: Partial<typeof CYCLES_TEAM>, latestEndsAt: string) {
        vi.useFakeTimers({ now: NOW });
        try {
          prisma.team.findUnique.mockResolvedValue({ ...CYCLES_TEAM, ...team });
          prisma.cycle.findFirst
            .mockResolvedValueOnce({ ...TEST_CYCLE, endsAt: new Date(latestEndsAt) })
            .mockResolvedValue(null);
          prisma.cycle.findMany.mockResolvedValue([]);
          prisma.cycle.create.mockImplementation(({ data }) =>
            Promise.resolve({ ...TEST_CYCLE, ...data }),
          );
          const created = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id, 2);
          return created.map(c => [
            c.startsAt.toISOString().slice(0, 10),
            c.endsAt.toISOString().slice(0, 10),
          ]);
        } finally {
          vi.useRealTimers();
        }
      }

      it('leaves the cooldown gap in weeks', async () => {
        expect(await generate({ cycleCooldownTime: 1 }, '2026-09-14T00:00:00Z')).toEqual([
          ['2026-09-21', '2026-10-05'],
          ['2026-10-12', '2026-10-26'],
        ]);
      });

      it('starts over from today when the latest cycle is long past', async () => {
        expect(await generate({}, '2025-09-01T00:00:00Z')).toEqual([
          ['2026-09-07', '2026-09-21'],
          ['2026-09-21', '2026-10-05'],
        ]);
      });

      it('stays contiguous when the latest cycle has only just ended', async () => {
        expect((await generate({}, '2026-08-31T00:00:00Z'))[0]).toEqual([
          '2026-08-31',
          '2026-09-14',
        ]);
      });

      it('moves new cycles onto a changed start day', async () => {
        expect((await generate({ cycleStartDay: 0 }, '2026-09-14T00:00:00Z'))[0]).toEqual([
          '2026-09-20',
          '2026-10-04',
        ]);
      });
    });

    it('yields (creates nothing) when a concurrent writer filled the span before the lock was won', async () => {
      prisma.team.findUnique.mockResolvedValue(CYCLES_TEAM);
      prisma.cycle.findFirst
        .mockResolvedValueOnce(null) // latest cycle
        .mockResolvedValueOnce({ id: 'someone-elses' }); // overlap found under the lock
      prisma.cycle.findMany.mockResolvedValue([]);

      const result = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id, 2);

      expect(result).toEqual([]);
      expect(prisma.cycle.create).not.toHaveBeenCalled();
    });

    it('returns no cycles when the team does not have cycles enabled', async () => {
      prisma.team.findUnique.mockResolvedValue({ ...CYCLES_TEAM, cyclesEnabled: false });

      const result = await service.autoCreateUpcomingCycles(TEST_ORG.id, TEST_TEAM.id);

      expect(result).toEqual([]);
    });
  });

  describe('per-team advisory lock (overlap check-then-write must be serialised)', () => {
    const lockCalls = () =>
      prisma.$queryRaw.mock.calls.map(c => String((c[0] as string[]).join('?')));

    it('create takes the team lock before its overlap read', async () => {
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.create.mockResolvedValue(TEST_CYCLE);
      await service.create(TEST_ORG.id, {
        endsAt: '2031-01-15T00:00:00Z',
        startsAt: '2031-01-01T00:00:00Z',
        teamId: TEST_TEAM.id,
      });
      expect(lockCalls()[0]).toContain('pg_advisory_xact_lock');
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.cycle.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('unarchive takes the team lock before its overlap read', async () => {
      prisma.cycle.findUnique.mockResolvedValue({ ...TEST_CYCLE, archivedAt: new Date() });
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.update.mockResolvedValue(TEST_CYCLE);
      await service.unarchive(TEST_CYCLE.id);
      expect(lockCalls()[0]).toContain('pg_advisory_xact_lock');
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.cycle.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('a date-changing update takes the team lock before its overlap read', async () => {
      prisma.cycle.findUnique.mockResolvedValue(TEST_CYCLE);
      prisma.cycle.findFirst.mockResolvedValue(null);
      prisma.cycle.update.mockResolvedValue(TEST_CYCLE);
      await service.update(TEST_CYCLE.id, { endsAt: '2031-06-01T00:00:00Z' });
      expect(lockCalls()[0]).toContain('pg_advisory_xact_lock');
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.cycle.findFirst.mock.invocationCallOrder[0],
      );
    });
  });
});
