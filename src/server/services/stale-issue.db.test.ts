/**
 * Real-Postgres tests for the auto-close / auto-archive sweep: which issues the
 * filters pick, and that several ws-server instances sweeping at once handle
 * each issue exactly once. Mocks cannot show either.
 *
 * Opt in with a migrated scratch database:
 *   STALE_ISSUE_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/stale-issue.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Prisma, PrismaClient } from '../../generated/prisma';
import { AnalyticsService } from './analytics.service';
import { CycleService } from './cycle.service';
import { IssueService } from './issue.service';
import { IssueActivityService } from './issue-activity.service';
import type { IssueUpdateDeps } from './issue-update';
import { StaleIssueService } from './stale-issue.service';
import { SyncService } from './sync.service';

const DB_URL = process.env.STALE_ISSUE_TEST_DB;
const NOW = new Date();
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const OLD = daysAgo(100);
const RECENT = daysAgo(5);

describe.skipIf(!DB_URL)('stale issue sweep against real Postgres', () => {
  let prisma: PrismaClient;
  let deps: IssueUpdateDeps;
  let orgId: string;
  let teamId: string;
  let userId: string;
  let n = 0;
  const states: Record<string, string> = {};
  const dispatchEvents = vi.fn().mockResolvedValue([]);
  const createForStatusChanges = vi.fn().mockResolvedValue([]);

  function issue(state: string, extra: Partial<Prisma.IssueUncheckedCreateInput> = {}) {
    n += 1;
    return prisma.issue.create({
      data: {
        identifier: `STL-${n}`,
        number: n,
        organizationId: orgId,
        stateId: states[state],
        teamId,
        title: `Issue ${n}`,
        updatedAt: OLD,
        ...extra,
      },
    });
  }

  const sweep = () => new StaleIssueService(prisma, deps).sweep(NOW);
  const setPeriods = (autoClosePeriod: number | null, autoArchivePeriod: number | null) =>
    prisma.team.update({ data: { autoArchivePeriod, autoClosePeriod }, where: { id: teamId } });
  const idsWhere = async (where: Prisma.IssueWhereInput) =>
    (
      await prisma.issue.findMany({
        select: { id: true },
        where: { organizationId: orgId, ...where },
      })
    )
      .map(i => i.id)
      .sort();

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    deps = {
      issue: new IssueService(prisma),
      issueActivity: new IssueActivityService(prisma),
      notification: {
        autoSubscribeMany: vi.fn(),
        createForIssueAssignments: vi.fn(),
        createForStatusChanges,
      } as unknown as IssueUpdateDeps['notification'],
      sync: new SyncService(prisma, { publish: async () => 1 } as unknown as Redis),
      webhook: { dispatchEvents, isTeamPrivate: vi.fn().mockResolvedValue(false) },
    };
    const key = `stl-${randomUUID().slice(0, 8)}`;
    orgId = (await prisma.organization.create({ data: { name: key, urlKey: key } })).id;
    teamId = (
      await prisma.team.create({
        data: { displayName: 'Stale', key: 'STL', name: 'Stale', organizationId: orgId },
      })
    ).id;
    for (const [position, type] of (
      ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'] as const
    ).entries()) {
      states[type] = (
        await prisma.workflowState.create({
          data: { color: '#000', name: type, position, teamId, type },
        })
      ).id;
    }
    userId = randomUUID();
    await prisma.user.create({
      data: {
        displayName: 'S',
        email: `${userId}@example.test`,
        id: userId,
        initials: 'S',
        name: 'S',
      },
    });
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await prisma.issue.deleteMany({ where: { organizationId: orgId } });
    await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
    await prisma.team.update({ data: { archivedAt: null }, where: { id: teamId } });
    await prisma.organization.update({ data: { suspendedAt: null }, where: { id: orgId } });
  });

  afterAll(async () => {
    if (!prisma) {
      return;
    }
    if (orgId) {
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
    }
    if (userId) {
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  it('closes only inactive backlog and unstarted issues', async () => {
    await setPeriods(2, null);
    const parentOfOpen = await issue('backlog');
    const stale = [
      await issue('backlog'),
      await issue('unstarted'),
      await issue('backlog', { dueDate: OLD, snoozedUntilAt: OLD, startDate: OLD }),
    ];
    await issue('started', { parentId: parentOfOpen.id });
    await issue('triage');
    await issue('completed');
    await issue('backlog', { updatedAt: RECENT });
    await issue('backlog', { trashed: true });
    await issue('backlog', { archivedAt: OLD });
    await issue('backlog', { snoozedUntilAt: new Date(NOW.getTime() + DAY) });
    const discussed = await issue('backlog');
    await prisma.comment.create({
      data: { authorId: userId, body: 'still relevant', issueId: discussed.id, updatedAt: RECENT },
    });
    const labelled = await issue('backlog');
    await prisma.issueActivity.create({
      data: { createdAt: RECENT, field: 'labelAdded', issueId: labelled.id },
    });

    expect(await sweep()).toEqual({ archived: 0, closed: 3 });

    const closed = await idsWhere({ canceledAt: { not: null }, stateId: states.canceled });
    expect(closed).toEqual(stale.map(i => i.id).sort());
    const actions = await prisma.syncAction.findMany({ where: { organizationId: orgId } });
    expect(actions.map(a => [a.action, a.modelName, a.modelId]).sort()).toEqual(
      closed.map(id => ['U', 'Issue', id]).sort(),
    );
    const activity = await prisma.issueActivity.findMany({
      where: { field: 'stateId', issue: { organizationId: orgId } },
    });
    expect(activity).toHaveLength(3);
    expect(activity.every(a => a.actorId === null && a.newValue === states.canceled)).toBe(true);
  });

  it('keeps an issue with recent or planned work around it', async () => {
    await setPeriods(2, null);
    const soon = new Date(NOW.getTime() + DAY);
    await issue('backlog', { dueDate: soon });
    await issue('backlog', { dueDate: RECENT });
    await issue('backlog', { startDate: soon });
    // Woke up a few days ago: nobody has had the period to look at it again.
    await issue('backlog', { snoozedUntilAt: RECENT });
    const cycle = await prisma.cycle.create({
      data: { endsAt: soon, number: 9, organizationId: orgId, startsAt: OLD, teamId },
    });
    await issue('unstarted', { cycleId: cycle.id });
    const parent = await issue('backlog');
    await issue('completed', { completedAt: RECENT, parentId: parent.id, updatedAt: RECENT });
    await issue('backlog', {
      files: { create: { key: 'k', mimeType: 'text/plain', name: 'f', size: 1, url: '/f' } },
    });
    await issue('backlog', { reactions: { create: { emoji: '+1', userId } } });
    await issue('backlog', {
      reminders: { create: { organizationId: orgId, remindAt: soon, userId } },
    });
    const field = await prisma.customFieldDefinition.create({
      data: { name: 'f', organizationId: orgId, teamId, type: 'text' },
    });
    await issue('backlog', {
      customFieldValues: { create: { definitionId: field.id, value: 'x' } },
    });
    const [from, to] = [await issue('backlog'), await issue('backlog')];
    await prisma.issueRelation.create({
      data: { issueId: from.id, relatedIssueId: to.id, type: 'blocks' },
    });
    const integration = await prisma.gitHubIntegration.create({
      data: {
        accessToken: 't',
        createdById: userId,
        githubLogin: 'g',
        githubUserId: 1,
        organizationId: orgId,
        webhookSecret: 's',
      },
    });
    await issue('backlog', {
      pullRequests: {
        create: {
          authorLogin: 'g',
          headBranch: 'b',
          integrationId: integration.id,
          organizationId: orgId,
          prNumber: 1,
          repoFullName: 'o/r',
          state: 'open',
          title: 'PR',
          updatedAt: OLD,
          url: 'https://example.test/1',
        },
      },
    });

    await sweep();

    expect(await idsWhere({ stateId: states.canceled })).toEqual([]);
  });

  it('does not complete the parent of a sub-issue it gave up on', async () => {
    await setPeriods(2, null);
    await prisma.team.update({ data: { autoCloseParentIssues: true }, where: { id: teamId } });
    const parent = await issue('started', { updatedAt: RECENT });
    const child = await issue('backlog', { parentId: parent.id });

    expect(await sweep()).toEqual({ archived: 0, closed: 1 });

    expect(await idsWhere({ stateId: states.canceled })).toEqual([child.id]);
    expect(await idsWhere({ stateId: states.started })).toEqual([parent.id]);
  });

  it('archives only issues closed before the period that nothing still tracks', async () => {
    await setPeriods(null, 2);
    const cycle = (endsAt: Date, number: number) =>
      prisma.cycle.create({
        data: { endsAt, number, organizationId: orgId, startsAt: daysAgo(120), teamId },
      });
    const [ended, running] = [
      await cycle(daysAgo(90), 1),
      await cycle(new Date(NOW.getTime() + DAY), 2),
    ];
    const project = (archivedAt: Date | null) =>
      prisma.project.create({
        data: { archivedAt, name: 'P', organizationId: orgId, slugId: randomUUID().slice(0, 12) },
      });
    const [live, gone] = [await project(null), await project(OLD)];

    const due = [
      await issue('completed', { completedAt: OLD, cycleId: ended.id }),
      await issue('canceled', { canceledAt: OLD, projectId: gone.id }),
      await issue('completed'),
    ];
    await issue('completed', { completedAt: OLD, cycleId: running.id });
    await issue('completed', { completedAt: OLD, projectId: live.id });
    await issue('completed', { completedAt: RECENT });
    await issue('completed', { completedAt: OLD, updatedAt: RECENT });
    await issue('completed', { completedAt: OLD, trashed: true });
    await issue('backlog');

    expect(await sweep()).toEqual({ archived: 3, closed: 0 });

    const archived = await idsWhere({ archivedAt: { not: null } });
    expect(archived).toEqual(due.map(i => i.id).sort());
    const actions = await prisma.syncAction.findMany({ where: { organizationId: orgId } });
    expect(actions.map(a => [a.action, a.modelId]).sort()).toEqual(
      archived.map(id => ['A', id]).sort(),
    );
    expect(await prisma.issueActivity.count({ where: { field: 'archived' } })).toBe(3);
    expect(dispatchEvents).toHaveBeenCalledWith(orgId, 'issue.archived', expect.any(Array));

    // The finished cycle keeps its statistics.
    const cycles = new CycleService(prisma);
    expect((await cycles.getProgressBatch([ended.id])).get(ended.id)).toEqual({
      progress: 1,
      scope: 1,
    });
    expect((await cycles.getVelocity(teamId)).cycles[0]?.completedIssues).toBe(1);

    // So do the analytics, which report on the same finished work.
    const analytics = new AnalyticsService(prisma);
    const weeks = await analytics.throughputByWeek({ orgId, teamId });
    expect(weeks.reduce((sum, w) => sum + w.count, 0)).toBe(5);
    expect((await analytics.cycleVelocityTrend({ orgId, teamId })).cycles[0]?.completedIssues).toBe(
      1,
    );
    expect(await analytics.cycleScopeAndCarryover(ended.id)).toMatchObject({
      completedCount: 1,
      totalCount: 1,
    });

    // Someone restores one: it stays restored.
    const issues = new IssueService(prisma);
    await issues.unarchive(due[0].id);
    expect(await sweep()).toEqual({ archived: 0, closed: 0 });

    // Archived by hand afterwards, it no longer counts as an automatic archive.
    await issues.archive(due[0].id);
    expect((await cycles.getProgressBatch([ended.id])).get(ended.id)?.scope).toBe(0);
  });

  it('handles each issue once when instances sweep at the same time', async () => {
    await setPeriods(2, 2);
    for (let i = 0; i < 12; i++) {
      await issue('backlog');
      await issue('completed', { completedAt: OLD });
    }

    const results = await Promise.all([sweep(), sweep(), sweep()]);

    expect(results.reduce((sum, r) => sum + r.closed, 0)).toBe(12);
    expect(results.reduce((sum, r) => sum + r.archived, 0)).toBe(12);
    expect(await prisma.syncAction.count({ where: { organizationId: orgId } })).toBe(24);
    expect(
      createForStatusChanges.mock.calls
        .flatMap(([, , items]) => items.map((i: { issue: { id: string } }) => i.issue.id))
        .sort(),
    ).toEqual(await idsWhere({ stateId: states.canceled }));
  });

  it('leaves an issue that was reopened just before the archive took its lock', async () => {
    await setPeriods(null, 2);
    const reopened = await issue('completed', { completedAt: OLD });
    const racing = new Proxy(prisma, {
      get: (target, prop) =>
        prop === '$transaction'
          ? async (...args: Parameters<PrismaClient['$transaction']>) => {
              await deps.issue.update(reopened.id, { stateId: states.started });
              return target.$transaction(...args);
            }
          : Reflect.get(target, prop),
    });

    const result = await new StaleIssueService(racing, deps).sweep(NOW);

    expect(result.archived).toBe(0);
    expect(await idsWhere({ archivedAt: null })).toEqual([reopened.id]);
  });

  it('leaves archived teams and suspended workspaces alone', async () => {
    await setPeriods(2, 2);
    await issue('backlog');
    await issue('completed', { completedAt: OLD });

    await prisma.team.update({ data: { archivedAt: OLD }, where: { id: teamId } });
    expect(await sweep()).toEqual({ archived: 0, closed: 0 });
    await prisma.team.update({ data: { archivedAt: null }, where: { id: teamId } });
    await prisma.organization.update({ data: { suspendedAt: OLD }, where: { id: orgId } });
    expect(await sweep()).toEqual({ archived: 0, closed: 0 });
    await prisma.organization.update({ data: { suspendedAt: null }, where: { id: orgId } });
    expect(await sweep()).toEqual({ archived: 1, closed: 1 });
  });
});
