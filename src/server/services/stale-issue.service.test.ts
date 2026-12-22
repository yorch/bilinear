import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ISSUE, TEST_ORG, TEST_TEAM } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import { runIssueUpdateEffects, writeIssueUpdate } from './issue-update';
import { monthsBefore, StaleIssueService } from './stale-issue.service';

vi.mock('./issue-update', () => ({ runIssueUpdateEffects: vi.fn(), writeIssueUpdate: vi.fn() }));

// Which issues qualify, and one-time handling across instances, are covered
// against real Postgres in `stale-issue.db.test.ts`.

const TEAM = {
  autoArchivePeriod: null as number | null,
  autoClosePeriod: 3 as number | null,
  id: TEST_TEAM.id,
  organizationId: TEST_ORG.id,
};

describe('monthsBefore', () => {
  it.each([
    ['2026-05-15T10:00:00.000Z', 3, '2026-02-15T10:00:00.000Z'],
    ['2026-03-31T00:00:00.000Z', 1, '2026-02-28T00:00:00.000Z'],
    ['2026-01-31T00:00:00.000Z', 14, '2024-11-30T00:00:00.000Z'],
  ])('%s minus %i months is %s', (from, months, expected) => {
    expect(monthsBefore(new Date(from), months).toISOString()).toBe(expected);
  });
});

describe('StaleIssueService', () => {
  let prisma: MockPrismaClient;
  let service: StaleIssueService;

  beforeEach(() => {
    vi.mocked(writeIssueUpdate)
      .mockReset()
      .mockImplementation(
        async (_deps, { issueId }) => ({ changes: [{ after: { id: issueId } }] }) as never,
      );
    vi.mocked(runIssueUpdateEffects).mockReset();
    prisma = createMockPrisma();
    prisma.team.findMany.mockResolvedValue([TEAM]);
    prisma.workflowState.findFirst.mockResolvedValue({ id: 'canceled-state' });
    prisma.issue.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    service = new StaleIssueService(prisma as never, {} as never);
  });

  it('closes through the shared issue update, with no actor', async () => {
    expect(await service.sweep()).toEqual({ archived: 0, closed: 2 });
    expect(writeIssueUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        cascade: false,
        input: { stateId: 'canceled-state' },
        issueId: 'a',
        orgId: TEST_ORG.id,
      }),
    );
    // One effects call for the batch, or the per-recipient email cap never applies.
    expect(runIssueUpdateEffects).toHaveBeenCalledTimes(1);
    expect(runIssueUpdateEffects).toHaveBeenCalledWith(expect.anything(), {
      actorId: null,
      changes: [{ after: { id: 'a' } }, { after: { id: 'b' } }],
      orgId: TEST_ORG.id,
    });
  });

  it('skips an issue that stopped being stale before it was locked', async () => {
    prisma.issue.count.mockResolvedValueOnce(0).mockResolvedValue(1);
    vi.mocked(writeIssueUpdate).mockImplementation(async (_deps, { authorize }) => {
      await authorize?.(TEST_ISSUE as never);
      return { changes: [{}] } as never;
    });
    expect(await service.sweep()).toEqual({ archived: 0, closed: 1 });
  });

  it('carries on after one issue fails', async () => {
    vi.mocked(writeIssueUpdate).mockRejectedValueOnce(new Error('boom'));
    expect(await service.sweep()).toEqual({ archived: 0, closed: 1 });
  });

  it('does nothing for a team without a canceled state', async () => {
    prisma.workflowState.findFirst.mockResolvedValue(null);
    expect(await service.sweep()).toEqual({ archived: 0, closed: 0 });
    expect(writeIssueUpdate).not.toHaveBeenCalled();
  });

  it('does not start a second sweep while one is running', async () => {
    const [, second] = await Promise.all([service.sweep(), service.sweep()]);
    expect(second).toEqual({ archived: 0, closed: 0 });
    expect(prisma.team.findMany).toHaveBeenCalledTimes(1);
  });
});
