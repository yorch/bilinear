/**
 * Real-Postgres tests for deleting a team while moving its issues: the move is
 * one raw UPDATE, which mocks can only match as text.
 *
 * Opt in with a migrated scratch database:
 *   TEAM_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/team.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Prisma, PrismaClient, type WorkflowStateType } from '../../generated/prisma';
import { TeamService } from './team.service';

const DB_URL = process.env.TEAM_TEST_DB;
const STAMP = new Date('2026-01-02T03:04:05Z');

describe.skipIf(!DB_URL)('TeamService against real Postgres', () => {
  let prisma: PrismaClient;
  let service: TeamService;
  let orgId: string;

  async function team(
    key: string,
    stateSpecs: [name: string, type: WorkflowStateType][],
    issueCount = 0,
  ) {
    const row = await prisma.team.create({
      data: { displayName: key, issueCount, key, name: key, organizationId: orgId },
    });
    const states: Record<string, string> = {};
    for (const [position, [name, type]] of stateSpecs.entries()) {
      const { id } = await prisma.workflowState.create({
        data: { color: '#000', name, position, teamId: row.id, type },
      });
      states[name] = id;
    }
    return { id: row.id, states };
  }

  function issue(
    t: { id: string; states: Record<string, string> },
    key: string,
    number: number,
    state: string,
    extra: Partial<Prisma.IssueUncheckedCreateInput> = {},
  ) {
    return prisma.issue.create({
      data: {
        identifier: `${key}-${number}`,
        number,
        organizationId: orgId,
        stateId: t.states[state],
        teamId: t.id,
        title: `${key} ${number}`,
        ...extra,
      },
    });
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    service = new TeamService(prisma);
    const key = `team-${randomUUID().slice(0, 8)}`;
    orgId = (await prisma.organization.create({ data: { name: key, urlKey: key } })).id;
  });

  afterAll(async () => {
    if (orgId) {
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
    }
    await prisma?.$disconnect();
  });

  it('re-homes issues by the same rules as a single team move', async () => {
    const from = await team('SRC', [
      ['Backlog', 'backlog'],
      ['Review', 'started'],
      ['QA', 'started'],
      ['Shipped', 'completed'],
    ]);
    const to = await team(
      'DST',
      [
        ['Todo', 'unstarted'],
        ['Doing', 'started'],
        ['Review', 'completed'],
        ['Done', 'completed'],
      ],
      7,
    );
    const cycle = await prisma.cycle.create({
      data: {
        endsAt: new Date(),
        number: 1,
        organizationId: orgId,
        startsAt: STAMP,
        teamId: from.id,
      },
    });
    const label = (name: string, teamId: string | null) =>
      prisma.issueLabel.create({ data: { color: '#000', name, organizationId: orgId, teamId } });
    const [teamLabel, orgLabel] = [await label('old', from.id), await label('shared', null)];
    const field = (name: string, teamId: string | null) =>
      prisma.customFieldDefinition.create({
        data: { name, organizationId: orgId, teamId, type: 'text' },
      });
    const [teamField, orgField] = [await field('old', from.id), await field('shared', null)];

    const qa = await issue(from, 'SRC', 1, 'QA', {
      addedToCycleAt: STAMP,
      customFieldValues: {
        create: [
          { definitionId: teamField.id, value: 'x' },
          { definitionId: orgField.id, value: 'y' },
        ],
      },
      cycleId: cycle.id,
      labelAssignments: { create: [{ labelId: teamLabel.id }, { labelId: orgLabel.id }] },
      startedAt: STAMP,
    });
    const review = await issue(from, 'SRC', 2, 'Review', { startedAt: STAMP });
    const shipped = await issue(from, 'SRC', 3, 'Shipped', { completedAt: STAMP });
    const backlog = await issue(from, 'SRC', 4, 'Backlog');
    const archived = await issue(from, 'SRC', 5, 'Backlog', { archivedAt: STAMP });

    const { movedIssues } = await service.delete(from.id, {
      issueAction: 'MOVE',
      moveToTeamId: to.id,
    });

    expect(movedIssues.map(i => [i.id, i.identifier, i.movedFromTeamId])).toEqual([
      [qa.id, 'DST-8', from.id],
      [review.id, 'DST-9', from.id],
      [shipped.id, 'DST-10', from.id],
      [backlog.id, 'DST-11', from.id],
    ]);
    const [movedQa, movedReview, movedShipped, movedBacklog] = movedIssues;
    expect(movedQa).toMatchObject({
      addedToCycleAt: null,
      cycleId: null,
      labelAssignments: [{ labelId: orgLabel.id }],
      previousIdentifiers: ['SRC-1'],
      startedAt: STAMP,
      stateId: to.states.Doing,
      teamId: to.id,
    });
    expect(movedQa).toMatchObject({ customFieldValues: [{ definitionId: orgField.id }] });
    // Same name wins over same type, and the type change stamps it completed.
    expect(movedReview.stateId).toBe(to.states.Review);
    expect(movedReview.completedAt).not.toBeNull();
    // Same type: the original completion date stands.
    expect(movedShipped).toMatchObject({ completedAt: STAMP, stateId: to.states.Review });
    // No name or type match and no default: the first state.
    expect(movedBacklog).toMatchObject({ completedAt: null, stateId: to.states.Todo });

    expect((await prisma.team.findUniqueOrThrow({ where: { id: to.id } })).issueCount).toBe(11);
    expect(await prisma.issue.findUniqueOrThrow({ where: { id: archived.id } })).toMatchObject({
      identifier: 'SRC-5',
      teamId: from.id,
    });
  });

  /** Run `during` while another transaction holds the row lock on `teamId`. */
  async function whileTeamLocked(
    teamId: string,
    write: (tx: Prisma.TransactionClient) => Promise<unknown>,
    during: () => Promise<void>,
  ) {
    await prisma.$transaction(async tx => {
      await tx.team.update({ data: { issueCount: { increment: 1 } }, where: { id: teamId } });
      await write(tx);
      await during();
    });
  }
  /** Until some statement is stuck behind that lock. */
  async function untilBlocked() {
    await expect
      .poll(async () => {
        const rows = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        return rows.length;
      })
      .toBeGreaterThan(0);
  }

  it('takes along an issue being created while the team is deleted', async () => {
    const from = await team('RCE', [['Todo', 'unstarted']]);
    const to = await team('TGT', [['Todo', 'unstarted']]);
    let deleting: ReturnType<TeamService['delete']> | undefined;

    await whileTeamLocked(
      from.id,
      tx =>
        tx.issue.create({
          data: {
            identifier: 'RCE-1',
            number: 1,
            organizationId: orgId,
            stateId: from.states.Todo,
            teamId: from.id,
            title: 'late',
          },
        }),
      async () => {
        deleting = service.delete(from.id, { issueAction: 'MOVE', moveToTeamId: to.id });
        await untilBlocked();
      },
    );

    expect((await deleting)?.movedIssues.map(i => i.identifier)).toEqual(['TGT-1']);
  });

  it('keeps the counter ahead of an issue restored while the team is deleted', async () => {
    const from = await team('RST', [['Todo', 'unstarted']], 2);
    const to = await team('CNT', [['Todo', 'unstarted']]);
    await issue(from, 'RST', 1, 'Todo');
    const archived = await issue(from, 'RST', 2, 'Todo', { archivedAt: STAMP });
    let deleting: ReturnType<TeamService['delete']> | undefined;

    await whileTeamLocked(
      to.id,
      async () => undefined,
      async () => {
        deleting = service.delete(from.id, { issueAction: 'MOVE', moveToTeamId: to.id });
        await untilBlocked();
        await prisma.issue.update({ data: { archivedAt: null }, where: { id: archived.id } });
      },
    );

    const moved = (await deleting)?.movedIssues ?? [];
    expect(moved).toHaveLength(2);
    expect((await prisma.team.findUniqueOrThrow({ where: { id: to.id } })).issueCount).toBe(
      Math.max(...moved.map(i => i.number)),
    );
  });

  it('refuses to move into an archived team and leaves everything as it was', async () => {
    const from = await team('KEP', [['Todo', 'unstarted']]);
    const to = await team('ARC', [['Todo', 'unstarted']]);
    await prisma.team.update({ data: { archivedAt: STAMP }, where: { id: to.id } });
    const kept = await issue(from, 'KEP', 1, 'Todo');

    await expect(
      service.delete(from.id, { issueAction: 'MOVE', moveToTeamId: to.id }),
    ).rejects.toMatchObject({ name: 'TeamNotFoundError' });
    expect(await prisma.issue.findUniqueOrThrow({ where: { id: kept.id } })).toMatchObject({
      teamId: from.id,
    });
    expect((await prisma.team.findUniqueOrThrow({ where: { id: from.id } })).archivedAt).toBeNull();
  });

  it('seeds one triage state however often triage is switched on', async () => {
    const { id } = await team('TRI', [['Backlog', 'backlog']]);
    expect((await service.update(id, { triageEnabled: true })).triageState?.action).toBe('I');
    await service.update(id, { triageEnabled: false });
    expect((await service.update(id, { triageEnabled: true })).triageState).toBeNull();

    const triage = await prisma.workflowState.findMany({ where: { teamId: id, type: 'triage' } });
    expect(triage).toHaveLength(1);
    await prisma.workflowState.update({
      data: { archivedAt: STAMP },
      where: { id: triage[0].id },
    });
    expect((await service.update(id, { triageEnabled: true })).triageState).toMatchObject({
      action: 'U',
      state: { archivedAt: null, id: triage[0].id },
    });
  });

  it('joins the teams that can still be joined, without widening an earlier role', async () => {
    const user = await prisma.user.create({
      data: { displayName: 'J', email: `${randomUUID()}@x.test`, initials: 'J', name: 'J' },
    });
    try {
      const fresh = await team('JFR', []);
      const wasAdmin = await team('JAD', []);
      const wasGuest = await team('JGU', []);
      const current = await team('JCU', []);
      const archived = await team('JAR', []);
      await prisma.team.update({ data: { archivedAt: STAMP }, where: { id: archived.id } });
      await prisma.teamMembership.create({
        data: { isOwner: true, teamId: current.id, userId: user.id },
      });
      await prisma.teamMemberRole.createMany({
        data: [
          { role: 'admin', teamId: wasAdmin.id, userId: user.id },
          { role: 'guest', teamId: wasGuest.id, userId: user.id },
          { role: 'admin', teamId: current.id, userId: user.id },
        ],
      });

      const all = [fresh, wasAdmin, wasGuest, current, archived].map(t => t.id);
      const joined = await service.joinTeams(orgId, user.id, [...all, randomUUID()]);
      expect(joined.map(m => m.teamId).sort()).toEqual([fresh.id, wasAdmin.id, wasGuest.id].sort());
      expect(await service.joinTeams(orgId, user.id, all)).toEqual([]);

      const roles = await prisma.teamMemberRole.findMany({ where: { userId: user.id } });
      expect(Object.fromEntries(roles.map(r => [r.teamId, r.role]))).toEqual({
        [current.id]: 'admin',
        [fresh.id]: 'member',
        [wasAdmin.id]: 'member',
        [wasGuest.id]: 'guest',
      });
    } finally {
      await prisma.user.delete({ where: { id: user.id } });
    }
  });
});
