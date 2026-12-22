/**
 * Real-Postgres tests for the two team operations that move many issues at
 * once: archiving a workflow state and rolling a cycle over. Row locks, raw
 * SQL and array columns do not exist in a mock.
 *
 * Opt in with a migrated scratch database:
 *   TEAM_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/team-config.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Prisma, PrismaClient, type WorkflowStateType } from '../../generated/prisma';
import { AnalyticsService } from './analytics.service';
import { CycleService } from './cycle.service';
import { SyncService } from './sync.service';
import { WorkflowStateService } from './workflow-state.service';

const DB_URL = process.env.TEAM_TEST_DB;
const DAY = 86_400_000;
const LONG_AGO = new Date('2026-01-02T03:04:05Z');

describe.skipIf(!DB_URL)('team configuration against real Postgres', { timeout: 60_000 }, () => {
  let prisma: PrismaClient;
  let orgId: string;
  let userId: string;
  let teamCount = 0;

  async function team(specs: [name: string, type: WorkflowStateType][]) {
    const key = `T${++teamCount}`;
    const row = await prisma.team.create({
      data: { displayName: key, key, name: key, organizationId: orgId },
    });
    const states: Record<string, string> = {};
    for (const [position, [name, type]] of specs.entries()) {
      const { id } = await prisma.workflowState.create({
        data: { color: '#000', name, position, teamId: row.id, type },
      });
      states[name] = id;
    }
    return { id: row.id, key, states };
  }

  async function issues(
    t: Awaited<ReturnType<typeof team>>,
    rows: Array<Partial<Prisma.IssueUncheckedCreateInput> & { state: string }>,
  ) {
    const from = await prisma.issue.count({ where: { teamId: t.id } });
    const created = await prisma.issue.createManyAndReturn({
      data: rows.map(({ state, ...extra }, i) => ({
        identifier: `${t.key}-${from + i + 1}`,
        number: from + i + 1,
        organizationId: orgId,
        stateId: t.states[state],
        teamId: t.id,
        title: `Issue ${i}`,
        ...extra,
      })),
      select: { id: true },
    });
    return created.map(i => i.id);
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    const key = `config-${randomUUID().slice(0, 8)}`;
    orgId = (await prisma.organization.create({ data: { name: key, urlKey: key } })).id;
    userId = (
      await prisma.user.create({
        data: { displayName: key, email: `${key}@example.com`, initials: 'T', name: key },
      })
    ).id;
  });

  afterAll(async () => {
    if (orgId) {
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma?.$disconnect();
  });

  it('moves every issue out of an archived state, with history and SyncActions', async () => {
    const t = await team([
      ['Doing', 'started'],
      ['Shipped', 'completed'],
    ]);
    // More than one batch, plus an archived issue nobody can see.
    const ids = await issues(t, [
      ...Array.from({ length: 510 }, () => ({ state: 'Doing' })),
      { archivedAt: LONG_AGO, state: 'Doing' },
    ]);
    const service = new WorkflowStateService(prisma);
    const sync = new SyncService(prisma, {} as never);
    const state = await prisma.workflowState.findUniqueOrThrow({ where: { id: t.states.Doing } });

    await expect(service.archive(state)).rejects.toThrow('still holds 511 issues');
    expect(await service.usage(state.id)).toEqual({ archivedIssues: 1, issues: 510 });

    const { movedIssues } = await service.archive(state, {
      actorId: userId,
      moveToStateId: t.states.Shipped,
      record: async (tx, written) => {
        if ('issues' in written) {
          await sync.recordSyncActions(tx, orgId, 'U', 'Issue', written.issues);
        } else {
          await sync.recordSyncAction(tx, orgId, 'A', 'WorkflowState', state.id, written.state);
        }
      },
    });

    expect(movedIssues).toHaveLength(511);
    const rows = await prisma.issue.findMany({ where: { id: { in: ids } } });
    expect(rows.every(r => r.stateId === t.states.Shipped && r.completedAt)).toBe(true);
    expect(
      await prisma.issueActivity.count({
        where: { actorId: userId, field: 'stateId', oldValue: state.id },
      }),
    ).toBe(511);
    const actions = await prisma.syncAction.findMany({
      orderBy: { id: 'asc' },
      where: { modelId: { in: [...ids, state.id] }, organizationId: orgId },
    });
    expect(actions).toHaveLength(512);
    expect(actions.at(-1)).toMatchObject({ action: 'A', modelId: state.id });
    expect(actions[0].data).toMatchObject({
      completedAt: rows[0].completedAt?.toISOString(),
      id: movedIssues[0].id,
      labelAssignments: [],
      stateId: t.states.Shipped,
    });
  });

  it('keeps completion dates when the target is the same kind of state', async () => {
    const t = await team([
      ['Done', 'completed'],
      ['Released', 'completed'],
      ['Doing', 'started'],
    ]);
    const [id] = await issues(t, [{ completedAt: LONG_AGO, state: 'Released' }]);
    const service = new WorkflowStateService(prisma);
    const load = (name: string) =>
      prisma.workflowState.findUniqueOrThrow({ where: { id: t.states[name] } });

    await service.archive(await load('Released'), { moveToStateId: t.states.Done });
    expect(await prisma.issue.findUnique({ where: { id } })).toMatchObject({
      completedAt: LONG_AGO,
      stateId: t.states.Done,
    });
  });

  it('rolls nothing back into a state of another team, or an archived one', async () => {
    const t = await team([
      ['Todo', 'unstarted'],
      ['Old', 'unstarted'],
    ]);
    const other = await team([['Todo', 'unstarted']]);
    await issues(t, [{ state: 'Todo' }]);
    await prisma.workflowState.update({
      data: { archivedAt: LONG_AGO },
      where: { id: t.states.Old },
    });
    const service = new WorkflowStateService(prisma);
    const state = await prisma.workflowState.findUniqueOrThrow({ where: { id: t.states.Todo } });

    for (const moveToStateId of [other.states.Todo, t.states.Old, t.states.Todo]) {
      await expect(service.archive(state, { moveToStateId })).rejects.toThrow(
        'another active state of the same team',
      );
    }
    expect(await prisma.issue.count({ where: { stateId: state.id } })).toBe(1);
  });

  it('does not move issues into a state that is being archived meanwhile', async () => {
    const t = await team([
      ['A', 'started'],
      ['B', 'started'],
      ['C', 'started'],
    ]);
    const [id] = await issues(t, [{ state: 'A' }, { state: 'B' }]);
    const service = new WorkflowStateService(prisma);
    const load = (name: string) =>
      prisma.workflowState.findUniqueOrThrow({ where: { id: t.states[name] } });
    const [a, b] = [await load('A'), await load('B')];

    let moved = () => {};
    let release = () => {};
    const hasMoved = new Promise<void>(resolve => {
      moved = resolve;
    });
    const released = new Promise<void>(resolve => {
      release = resolve;
    });
    const archivingB = service.archive(b, {
      moveToStateId: t.states.C,
      record: async (_tx, written) => {
        if ('issues' in written) {
          moved();
          await released;
        }
      },
    });
    await hasMoved;
    const archivingA = service.archive(a, { moveToStateId: b.id }).catch((err: Error) => err);
    // Long enough for it to reach whatever it waits on.
    await new Promise(resolve => setTimeout(resolve, 300));
    release();
    await archivingB;

    expect(await archivingA).toMatchObject({ name: 'WorkflowStateMoveTargetError' });
    expect(await prisma.issue.findUnique({ where: { id } })).toMatchObject({ stateId: a.id });
  });

  it('a rolled-over cycle still reports what was in it, and the next one what it received', async () => {
    const t = await team([
      ['Todo', 'unstarted'],
      ['Done', 'completed'],
    ]);
    const start = Date.now() - 10 * DAY;
    const cycle = (number: number, from: number) =>
      prisma.cycle.create({
        data: {
          endsAt: new Date(from + 10 * DAY),
          number,
          organizationId: orgId,
          startsAt: new Date(from),
          teamId: t.id,
        },
      });
    const first = await cycle(1, start);
    const second = await cycle(2, start + 10 * DAY);
    const before = new Date(start - DAY);
    const [, openId] = await issues(t, [
      {
        addedToCycleAt: before,
        completedAt: new Date(start + 2 * DAY),
        cycleId: first.id,
        estimate: 3,
        state: 'Done',
      },
      { addedToCycleAt: before, cycleId: first.id, state: 'Todo' },
      { addedToCycleAt: new Date(start + 3 * DAY), cycleId: first.id, state: 'Todo' },
    ]);
    const cycles = new CycleService(prisma);
    const analytics = new AnalyticsService(prisma);
    const live = await cycles.getBurndown(first.id);

    await cycles.rollover(orgId, first.id);

    expect(await cycles.getBurndown(first.id)).toEqual(live);
    expect(live.at(-1)).toMatchObject({ completed: 1, remaining: 2, scope: 3 });
    expect((await cycles.getProgressBatch([first.id])).get(first.id)).toEqual({
      progress: 1 / 3,
      scope: 3,
    });
    expect(await analytics.cycleScopeAndCarryover(first.id)).toMatchObject({
      completedCount: 1,
      plannedCount: 2,
      scopeCreepCount: 1,
      totalCount: 3,
    });
    expect(await analytics.cycleScopeAndCarryover(second.id)).toMatchObject({
      carryoverCount: 2,
      plannedCount: 0,
      scopeCreepCount: 0,
    });
    // One of the two is taken out again.
    await prisma.issue.update({
      data: { addedToCycleAt: null, cycleId: null },
      where: { id: openId },
    });
    expect(await analytics.cycleScopeAndCarryover(second.id)).toMatchObject({ carryoverCount: 1 });
  });
});
