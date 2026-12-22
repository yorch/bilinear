import { beforeEach, describe, expect, it } from 'vitest';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import { type SyncActionRow, SyncService } from '../services/sync.service';
import { isEntityVisible } from './entity-visibility';
import { getSyncVisibilityBatch, type SyncVisibility } from './sync-visibility';

/**
 * Who sees a project, person by person. `services/project-visibility.db.test.ts`
 * runs the same table against Postgres through every channel; this one covers
 * the rule and the filter that needs no query, so it runs everywhere.
 */

const ORG = 'org';
const TEAMS = { open: [], secret: ['teamMember'], vault: [] } as Record<string, string[]>;
const EVERYONE = ['orgAdmin', 'outsider', 'teamMember', 'lead', 'joined'];
const INSIDERS = ['teamMember', 'lead', 'joined'];

// [project, its teams, who sees it]
const TABLE: Array<[string, string[], string[]]> = [
  ['one private team', ['secret'], INSIDERS],
  ['two private teams, member of one', ['secret', 'vault'], INSIDERS],
  ['a private team nobody here is on', ['vault'], ['lead', 'joined']],
  ['a private and a public team', ['secret', 'open'], EVERYONE],
  ['a public team', ['open'], EVERYONE],
  ['no team', [], EVERYONE],
];

/** The two queries behind the scope, with the filters Postgres would apply. */
function scopePrisma(): MockPrismaClient {
  const prisma = createMockPrisma();
  prisma.team.findMany.mockResolvedValue(
    ['secret', 'vault'].map(id => ({
      id,
      memberships: TEAMS[id].map(userId => ({ userId })),
      organizationId: ORG,
    })),
  );
  prisma.teamMemberRole.findMany.mockResolvedValue([]);
  prisma.project.findMany.mockImplementation(
    async ({ where }: { where: { teams: { every: { teamId: { in: string[] } } } } }) =>
      TABLE.filter(
        ([, teams]) =>
          teams.length > 0 && teams.every(t => where.teams.every.teamId.in.includes(t)),
      ).map(([id, teams]) => ({
        id,
        leadId: 'lead',
        members: [{ userId: 'joined' }],
        organizationId: ORG,
        teams: teams.map(teamId => ({ teamId })),
      })),
  );
  return prisma;
}

describe('who sees a project', () => {
  let scopes: Map<string, SyncVisibility>;
  let sync: SyncService;
  beforeEach(async () => {
    const prisma = scopePrisma();
    const all = await getSyncVisibilityBatch(
      prisma as never,
      EVERYONE.map(userId => ({ orgId: ORG, userId })),
    );
    scopes = new Map(all.map(v => [v.userId, v]));
    sync = new SyncService(prisma as never, {} as never);
    // However many people and projects, one lookup.
    expect(prisma.project.findMany).toHaveBeenCalledTimes(1);
  });

  const seenBy = (test: (v: SyncVisibility) => boolean) =>
    EVERYONE.filter(who => test(scopes.get(who) as SyncVisibility));
  const inOrder = (people: string[]) => EVERYONE.filter(who => people.includes(who));

  it.each(TABLE)('with %s: by id, and what is attached to it', (id, _teams, people) => {
    expect(seenBy(v => isEntityVisible(v, 'Project', { id }))).toEqual(inOrder(people));
    expect(
      seenBy(v => isEntityVisible(v, 'Document', { id: 'd', projectId: id, teamId: null })),
    ).toEqual(inOrder(people));
  });

  it.each(TABLE)('with %s: in delta and live rows', async (id, _teams, people) => {
    const row = (action: string, modelName: string, data: object) =>
      ({
        action,
        createdAt: new Date(),
        data,
        id: BigInt(1),
        modelId: modelName === 'Project' ? id : 'x',
        modelName,
        organizationId: ORG,
        xactId: BigInt(1),
      }) as SyncActionRow;
    const attached = ['ProjectUpdate', 'ProjectMilestone', 'Document', 'InitiativeProject'];
    for (const who of EVERYONE) {
      const rows = [
        row('I', 'Project', { id, name: 'n' }),
        row('U', 'Project', { id, name: 'n' }),
        ...attached.map(model => row('U', model, { id: 'x', projectId: id })),
      ];
      const out = await sync.filterVisibleActions(rows, scopes.get(who) as SyncVisibility);
      expect([who, out.map(r => [r.action, r.modelName, r.data])]).toEqual([
        who,
        people.includes(who)
          ? rows.map(r => [r.action, r.modelName, r.data])
          : [['D', 'Project', { hidden: true }]],
      ]);
    }
  });

  it('never looks projects up where no team is hidden from anyone', async () => {
    const prisma = scopePrisma();
    prisma.team.findMany.mockResolvedValue([]);
    await getSyncVisibilityBatch(prisma as never, [{ orgId: ORG, userId: 'outsider' }]);
    expect(prisma.project.findMany).not.toHaveBeenCalled();
  });
});
