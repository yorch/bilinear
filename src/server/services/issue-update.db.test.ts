/**
 * Real-Postgres tests for the issue write path: row locks, label merging and
 * cross-team cascades depend on what the database does, which a mocked client
 * cannot show.
 *
 * Opt in with a migrated scratch database:
 *   ISSUE_UPDATE_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/issue-update.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../generated/prisma';
import type { IssueService } from './issue.service';
import { applyIssueUpdate, runIssueUpdateEffects } from './issue-update';
import { createIssueUpdateDeps } from './issue-update-deps';

const DB_URL = process.env.ISSUE_UPDATE_TEST_DB;

describe.skipIf(!DB_URL)('issue updates against real Postgres', () => {
  let prisma: PrismaClient;
  let deps: ReturnType<typeof createIssueUpdateDeps>;
  let issues: IssueService;
  let orgId: string;
  let userId: string;
  let otherId: string;
  let queries = 0;
  const teams: Record<'A' | 'B', { canceled: string; done: string; id: string; todo: string }> =
    {} as never;

  const create = (team: 'A' | 'B', extra: Record<string, unknown> = {}) =>
    issues.create(orgId, userId, { teamId: teams[team].id, title: 'T', ...extra });
  const label = async (name: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.issueLabel.create({
        data: { color: '#000', name: `${name}-${randomUUID()}`, organizationId: orgId, ...extra },
      })
    ).id;
  const labelsOf = async (issueId: string) =>
    (await prisma.issueLabelAssignment.findMany({ where: { issueId } })).map(a => a.labelId).sort();
  const stateOf = async (id: string) =>
    (await prisma.issue.findUniqueOrThrow({ where: { id } })).stateId;

  beforeAll(async () => {
    const client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DB_URL as string }),
      log: [{ emit: 'event', level: 'query' }],
    });
    client.$on('query', () => {
      queries += 1;
    });
    prisma = client as unknown as PrismaClient;
    deps = createIssueUpdateDeps(prisma);
    issues = deps.issue as IssueService;
    const suffix = randomUUID().slice(0, 8);
    orgId = (await prisma.organization.create({ data: { name: suffix, urlKey: `iu-${suffix}` } }))
      .id;
    const user = async (n: string) =>
      (
        await prisma.user.create({
          data: {
            displayName: n,
            email: `${n}-${suffix}@example.com`,
            emailNotificationsEnabled: false,
            initials: 'XX',
            name: n,
            orgMemberships: { create: { organizationId: orgId } },
          },
        })
      ).id;
    userId = await user('actor');
    otherId = await user('other');
    for (const key of ['A', 'B'] as const) {
      const { id } = await prisma.team.create({
        data: {
          autoCloseChildIssues: true,
          autoCloseParentIssues: true,
          displayName: key,
          key: `T${key}`,
          name: key,
          organizationId: orgId,
        },
      });
      const state = async (name: string, type: 'canceled' | 'completed' | 'unstarted') =>
        (await prisma.workflowState.create({ data: { color: '#000', name, teamId: id, type } })).id;
      teams[key] = {
        canceled: await state('Canceled', 'canceled'),
        done: await state('Done', 'completed'),
        id,
        todo: await state('Todo', 'unstarted'),
      };
      await prisma.team.update({
        data: { defaultIssueStateId: teams[key].todo },
        where: { id },
      });
    }
  });

  afterAll(async () => {
    if (orgId) {
      // Side effects run detached; let the last ones land before their rows go.
      await new Promise(resolve => setTimeout(resolve, 300));
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.automationRule.deleteMany({ where: { organizationId: orgId } });
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.issueLabel.deleteMany({ where: { organizationId: orgId } });
      await prisma.team.updateMany({
        data: { defaultIssueStateId: null },
        where: { organizationId: orgId },
      });
      await prisma.workflowState.deleteMany({ where: { team: { organizationId: orgId } } });
      await prisma.team.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } });
    }
    await prisma?.$disconnect();
  });

  it('bulk addLabelIds / removeLabelIds edit each issue’s own labels', async () => {
    const [a, b] = [await label('a'), await label('b')];
    const group = await label('group', { isGroup: true });
    const [g1, g2] = [
      await label('g1', { parentId: group }),
      await label('g2', { parentId: group }),
    ];
    const foreign = await label('foreign', { teamId: teams.B.id });
    const one = await create('A', { labelIds: [a, g1] });
    const two = await create('A');

    const { changes } = await issues.bulkUpdate(orgId, [one.id, two.id], {
      addLabelIds: [b, g2, foreign],
    });
    // g2 replaces its group sibling g1; another team's label never lands.
    expect(await labelsOf(one.id)).toEqual([a, b, g2].sort());
    expect(await labelsOf(two.id)).toEqual([b, g2].sort());
    expect(changes[0].after.labelAssignments?.map(l => l.labelId).sort()).toEqual(
      [a, b, g2].sort(),
    );

    await issues.bulkUpdate(orgId, [one.id, two.id], { removeLabelIds: [b] });
    expect(await labelsOf(one.id)).toEqual([a, g2].sort());
    expect(await labelsOf(two.id)).toEqual([g2]);
  });

  it('cascades use each issue’s own team states', async () => {
    const parent = await create('B');
    const child = await create('A', { parentId: parent.id });
    // Closing a parent stays within the team: the caller may not write to B.
    const closed = await issues.update(child.id, { stateId: teams.A.done });
    expect(closed.cascaded).toHaveLength(0);
    expect(await stateOf(child.id)).toBe(teams.A.done);
    expect(await stateOf(parent.id)).toBe(teams.B.todo);

    const top = await create('A');
    const kids = [await create('A', { parentId: top.id }), await create('B', { parentId: top.id })];
    const { cascaded } = await issues.update(top.id, { stateId: teams.A.canceled });
    expect(cascaded).toHaveLength(2);
    expect(await stateOf(kids[0].id)).toBe(teams.A.canceled);
    expect(await stateOf(kids[1].id)).toBe(teams.B.canceled);
  });

  it('closes the parent when its last two children close at the same moment', async () => {
    for (let i = 0; i < 10; i++) {
      const parent = await create('A');
      const kids = [
        await create('A', { parentId: parent.id }),
        await create('A', { parentId: parent.id }),
      ];
      await Promise.all(kids.map(k => issues.update(k.id, { stateId: teams.A.done })));
      expect(await stateOf(parent.id)).toBe(teams.A.done);
    }
  });

  it('a sub-issue in another team does not inherit the parent’s cycle', async () => {
    const cycle = await prisma.cycle.create({
      data: {
        endsAt: new Date('2030-01-15'),
        name: 'C',
        number: 1,
        organizationId: orgId,
        startsAt: new Date('2030-01-01'),
        teamId: teams.A.id,
      },
    });
    const parent = await create('A', { cycleId: cycle.id });
    expect((await create('B', { parentId: parent.id })).cycleId).toBeNull();
    expect((await create('A', { parentId: parent.id })).cycleId).toBe(cycle.id);
  });

  it('changing only the project drops the old project’s milestone', async () => {
    const project = async () =>
      prisma.project.create({
        data: { name: 'P', organizationId: orgId, slugId: randomUUID().slice(0, 12) },
      });
    const [p1, p2] = [await project(), await project()];
    const ms = await prisma.projectMilestone.create({ data: { name: 'M', projectId: p1.id } });
    const mk = () => create('A', { projectId: p1.id, projectMilestoneId: ms.id });
    const [x, y, z] = [await mk(), await mk(), await mk()];
    expect((await issues.update(x.id, { projectId: p2.id })).issue.projectMilestoneId).toBeNull();
    const moved = await issues.bulkUpdate(orgId, [y.id], { projectId: p2.id });
    expect(moved.issues[0].projectMilestoneId).toBeNull();
    const same = await issues.bulkUpdate(orgId, [z.id], { projectId: p1.id });
    expect(same.issues[0].projectMilestoneId).toBe(ms.id);
  });

  it('records history, notifies and subscribes for a bulk edit in a fixed number of queries', async () => {
    const run = async (count: number) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        ids.push((await create('A')).id);
      }
      const { changes } = await issues.bulkUpdate(orgId, ids, {
        assigneeId: otherId,
        stateId: teams.A.done,
      });
      queries = 0;
      await runIssueUpdateEffects(deps, { actorId: userId, changes, orgId });
      await vi.waitFor(async () => {
        const before = queries;
        const rows = await prisma.notification.count({
          where: { issueId: { in: ids }, type: 'ISSUE_ASSIGNED', userId: otherId },
        });
        expect(rows).toBe(count);
        queries = before;
      });
      const activity = await prisma.issueActivity.findMany({ where: { issueId: { in: ids } } });
      expect(activity).toHaveLength(count * 2);
      expect(activity.every(a => a.actorId === userId)).toBe(true);
      const subs = await prisma.notificationSubscription.count({ where: { issueId: { in: ids } } });
      expect(subs).toBe(count * 2);
    };
    await run(1);
    await run(40);
    // Emails are the only per-issue work, and 40 is past the per-person cap.
    expect(queries).toBeLessThan(30);
  });

  it('runs a rule end to end: state cascade and comment, with no actor and no re-trigger', async () => {
    const rules = [
      {
        actions: [
          { config: { stateId: teams.A.done }, type: 'set_state' },
          { config: { body: 'Closed by rule' }, type: 'post_comment' },
        ],
        triggerType: 'issue_priority_changed',
      },
      // Would reopen the issue forever if a rule's write could trigger rules.
      {
        actions: [{ config: { stateId: teams.A.todo }, type: 'set_state' }],
        triggerType: 'issue_state_changed',
      },
    ];
    await prisma.automationRule.createMany({
      data: rules.map(r => ({ ...r, createdById: otherId, name: 'r', organizationId: orgId })),
    });
    const parent = await create('A');
    const child = await create('A', { parentId: parent.id });

    await applyIssueUpdate(deps, {
      actorId: userId,
      input: { priority: 1 },
      issueId: child.id,
      orgId,
    });

    await vi.waitFor(async () => {
      const comment = await prisma.comment.findFirst({ where: { issueId: child.id } });
      expect(comment).toMatchObject({ authorId: otherId, body: 'Closed by rule' });
    });
    expect(await stateOf(child.id)).toBe(teams.A.done);
    expect(await stateOf(parent.id)).toBe(teams.A.done);
    const synced = await prisma.syncAction.findMany({
      where: { modelId: parent.id, organizationId: orgId },
    });
    expect(synced).toHaveLength(1);
    expect(
      await prisma.issueActivity.findFirst({ where: { field: 'stateId', issueId: child.id } }),
    ).toMatchObject({ actorId: null, newValue: teams.A.done });
  });
});
