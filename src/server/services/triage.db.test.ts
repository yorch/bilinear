/**
 * Real-Postgres tests for triage decisions and their undo. Which edits end the
 * undo is decided by `updatedAt` under a row lock, and the auto-close cascade is
 * several queries: a mocked client can show neither.
 *
 * Opt in with a migrated scratch database:
 *   TRIAGE_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/triage.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards.
 */

import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AutomationRule } from '../../generated/prisma';
import { PrismaClient } from '../../generated/prisma';
import { runIssueUpdateEffects, updateEffectsIdle } from './issue-update';
import { createIssueUpdateDeps } from './issue-update-deps';
import {
  type TriageDecision,
  TriageNotRevertableError,
  TriageService,
  triageDecisionAutomation,
} from './triage.service';

const DB_URL = process.env.TRIAGE_TEST_DB;

describe.skipIf(!DB_URL)('triage decisions against real Postgres', () => {
  let prisma: PrismaClient;
  let deps: ReturnType<typeof createIssueUpdateDeps>;
  let triage: TriageService;
  let orgId: string;
  let teamId: string;
  let userId: string;
  const states = {} as Record<'backlog' | 'canceled' | 'completed' | 'started' | 'triage', string>;

  const create = (extra: { parentId?: string; stateId?: string } = {}) =>
    deps.issue.create(orgId, userId, { stateId: states.triage, teamId, title: 'T', ...extra });
  const read = (id: string) => prisma.issue.findUniqueOrThrow({ where: { id } });
  const rule = (...actions: object[]): Promise<AutomationRule> =>
    prisma.automationRule.create({
      data: {
        actions,
        createdById: userId,
        name: 'r',
        organizationId: orgId,
        triggerType: 'issue_state_changed',
      },
    });
  /** What the resolver does once a decision is committed. */
  const finish = async ({ changes, issue }: TriageDecision) => {
    await runIssueUpdateEffects(
      { ...deps, automation: triageDecisionAutomation(prisma, deps, issue) },
      { actorId: userId, changes, orgId },
    );
    await updateEffectsIdle();
  };

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    deps = createIssueUpdateDeps(prisma);
    triage = new TriageService(prisma);
    const suffix = randomUUID().slice(0, 8);
    orgId = (await prisma.organization.create({ data: { name: suffix, urlKey: `tr-${suffix}` } }))
      .id;
    userId = (
      await prisma.user.create({
        data: {
          displayName: 'actor',
          email: `actor-${suffix}@example.com`,
          emailNotificationsEnabled: false,
          initials: 'XX',
          name: 'actor',
          orgMemberships: { create: { organizationId: orgId } },
        },
      })
    ).id;
    teamId = (
      await prisma.team.create({
        data: {
          autoCloseChildIssues: true,
          autoCloseParentIssues: true,
          displayName: 'A',
          key: 'TRI',
          name: 'A',
          organizationId: orgId,
          triageEnabled: true,
        },
      })
    ).id;
    for (const type of ['backlog', 'canceled', 'completed', 'started', 'triage'] as const) {
      states[type] = (
        await prisma.workflowState.create({ data: { color: '#000', name: type, teamId, type } })
      ).id;
    }
  });

  afterEach(async () => {
    await prisma?.automationRule.deleteMany({ where: { organizationId: orgId } });
  });

  afterAll(async () => {
    if (orgId) {
      await updateEffectsIdle();
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.workflowState.deleteMany({ where: { teamId } });
      await prisma.team.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma?.$disconnect();
  });

  it('declining a parent leaves its open sub-issues alone', async () => {
    const parent = await create();
    const child = await create({ parentId: parent.id, stateId: states.backlog });

    const { changes } = await triage.decline(deps, parent.id);

    expect(changes).toHaveLength(1);
    expect((await read(parent.id)).stateId).toBe(states.canceled);
    expect((await read(child.id)).stateId).toBe(states.backlog);
  });

  it.each([
    ['declining', () => triage.decline.bind(triage)],
    [
      'accepting as done',
      () => (d: typeof deps, id: string) => triage.accept(d, id, { stateId: states.completed }),
    ],
  ])('%s the last open sub-issue does not close its parent', async (_name, decide) => {
    const parent = await create({ stateId: states.backlog });
    const child = await create({ parentId: parent.id });

    await decide()(deps, child.id);

    expect((await read(parent.id)).stateId).toBe(states.backlog);
  });

  it('undoes a decision that automations edited, without closing relatives', async () => {
    const label = await prisma.issueLabel.create({
      data: { color: '#000', name: randomUUID(), organizationId: orgId },
    });
    await rule(
      { config: { stateId: states.started }, type: 'set_state' },
      { config: { priority: 1 }, type: 'set_priority' },
      { config: { labelId: label.id }, type: 'add_label' },
      { config: { stateId: states.completed }, type: 'set_state' },
    );
    const parent = await create({ stateId: states.backlog });
    const issue = await create({ parentId: parent.id });

    await finish(await triage.accept(deps, issue.id, { stateId: states.backlog }));

    const edited = await read(issue.id);
    expect(edited).toMatchObject({ priority: 1, stateId: states.completed });
    expect(edited.startedAt).not.toBeNull();
    expect((await read(parent.id)).stateId).toBe(states.backlog);
    // Clients hold exactly what the row holds.
    const [synced] = await prisma.syncAction.findMany({
      orderBy: { id: 'desc' },
      take: 1,
      where: { modelId: issue.id, organizationId: orgId },
    });
    expect(synced.data).toMatchObject({
      priority: 1,
      stateId: states.completed,
      updatedAt: edited.updatedAt.toISOString(),
    });

    const { issue: restored } = await triage.revert(issue.id);
    expect(restored).toMatchObject({
      completedAt: null,
      startedAt: null,
      stateId: states.triage,
      triagedAt: null,
    });
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('refuses the undo when a person edits %s the automation', async (_name, first) => {
    await rule({ config: { priority: 1 }, type: 'set_priority' });
    const issue = await create();
    const edit = () => deps.issue.update(issue.id, { title: 'Edited by a person' });

    const decision = await triage.accept(deps, issue.id, { stateId: states.backlog });
    if (first) {
      await edit();
    }
    await finish(decision);
    if (!first) {
      await edit();
    }

    expect(await read(issue.id)).toMatchObject({ priority: 1, title: 'Edited by a person' });
    await expect(triage.revert(issue.id)).rejects.toBeInstanceOf(TriageNotRevertableError);
    expect((await read(issue.id)).title).toBe('Edited by a person');
  });
});
