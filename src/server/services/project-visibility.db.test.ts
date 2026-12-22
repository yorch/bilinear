/**
 * Who sees what of a project behind private teams, on every channel a project
 * leaves the server by, against real Postgres: the rule is mostly `where`
 * clauses, which a mock does not evaluate.
 *
 * Opt in with a migrated scratch database:
 *   PROJECT_TEST_DB=postgresql://user:pass@localhost/scratch \
 *     yarn vitest run src/server/services/project-visibility.db.test.ts
 * Skipped (not failed) when the variable is unset. Rows live under a throwaway
 * organization that is deleted afterwards. `lib/project-visibility.test.ts`
 * holds the same table for the checks that need no database.
 */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { makeExecutableSchema } from '@graphql-tools/schema';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../generated/prisma';
import type { GraphQLContext } from '../graphql/context';
import { createLoaders } from '../graphql/loaders';
import { getRequestVisibility } from '../graphql/request-visibility';
import { resolvers } from '../graphql/resolvers';
import { typeDefs } from '../graphql/schema';
import { getSyncVisibility } from '../lib/sync-visibility';
import { AnalyticsService } from './analytics.service';
import { DocumentService } from './document.service';
import { FavoriteService } from './favorite.service';
import { FileService } from './file.service';
import { ImportService } from './import.service';
import { InitiativeService } from './initiative.service';
import { IssueService } from './issue.service';
import { OrganizationService } from './organization.service';
import { ProjectService } from './project.service';
import { type SyncActionRow, SyncService } from './sync.service';
import { TeamService } from './team.service';
import { UserService } from './user.service';

// Node's own resolution, as `@graphql-tools/schema` gets it. Vite would pick the
// package's `.mjs` entry, a second copy that rejects the schema.
const { graphql } = createRequire(import.meta.url)('graphql') as typeof import('graphql');

const DB_URL = process.env.PROJECT_TEST_DB;
const schema = makeExecutableSchema({ resolvers, typeDefs });

/** Person -> org role. Everyone but `member` and `lead`/`joined` differs only in that. */
const PEOPLE = {
  admin: 'admin',
  guest: 'guest',
  joined: 'member',
  lead: 'member',
  outsider: 'member',
  owner: 'owner',
  teamMember: 'member',
} as const;
type Person = keyof typeof PEOPLE;

const EVERYONE = Object.keys(PEOPLE) as Person[];
/** Project -> its teams and exactly who may see it. */
const PROJECTS = {
  mixed: { sees: EVERYONE, teams: ['open', 'secret'] },
  privateOnly: { sees: ['joined', 'lead', 'teamMember'], teams: ['secret'] },
  publicOnly: { sees: EVERYONE, teams: ['open'] },
  teamless: { sees: EVERYONE, teams: [] },
  // `teamMember` is on one of the two, which is enough.
  twoPrivate: { sees: ['joined', 'lead', 'teamMember'], teams: ['secret', 'vault'] },
} as const satisfies Record<string, { sees: readonly Person[]; teams: readonly string[] }>;
type Kind = keyof typeof PROJECTS;
const KINDS = Object.keys(PROJECTS) as Kind[];

const visibleTo = (who: Person) =>
  KINDS.filter(kind => (PROJECTS[kind].sees as readonly Person[]).includes(who)).sort();

describe.skipIf(!DB_URL)('project visibility against real Postgres', () => {
  let prisma: PrismaClient;
  let orgId: string;
  let initiativeId: string;
  const users = {} as Record<Person, string>;
  const teams: Record<string, string> = {};
  const ids = {} as Record<
    Kind,
    {
      document: string;
      file: string;
      issue: string;
      milestone: string;
      project: string;
      update: string;
    }
  >;
  const kindOf = (key: keyof (typeof ids)[Kind]) =>
    new Map(KINDS.map(kind => [ids[kind][key], kind]));
  /** The kinds behind a list of ids, sorted, so a failure names the project. */
  const kinds = (key: keyof (typeof ids)[Kind], found: Iterable<string>) => {
    const map = kindOf(key);
    return [...found].flatMap(id => map.get(id) ?? []).sort();
  };

  const sync = () => {
    const service = new SyncService(prisma, { publish: vi.fn(async () => 1) } as never);
    return service;
  };

  function contextFor(who: Person): GraphQLContext {
    const project = new ProjectService(prisma);
    const ctx = {
      loaders: createLoaders(prisma, orgId, () => getRequestVisibility(ctx)),
      orgId,
      orgRole: PEOPLE[who],
      prisma,
      services: {
        analytics: new AnalyticsService(prisma),
        document: new DocumentService(prisma),
        favorite: new FavoriteService(prisma),
        file: new FileService(prisma),
        initiative: new InitiativeService(prisma, project),
        issue: new IssueService(prisma),
        organization: new OrganizationService(prisma),
        project,
        sync: sync(),
        team: new TeamService(prisma),
        user: new UserService(prisma),
        webhook: { dispatchEvent: vi.fn(async () => {}), dispatchEvents: vi.fn(async () => {}) },
      },
      userId: users[who],
    } as unknown as GraphQLContext;
    return ctx;
  }

  async function run(who: Person, source: string, variableValues?: Record<string, unknown>) {
    const contextValue = contextFor(who);
    const res = await graphql({ contextValue, schema, source, variableValues });
    if (!res.data && !res.errors?.[0]?.path) {
      throw new Error(`Invalid test query: ${res.errors?.[0]?.message}`);
    }
    return {
      code: res.errors?.[0]?.extensions?.code as string | undefined,
      context: contextValue,
      // biome-ignore lint/suspicious/noExplicitAny: shape depends on the query
      data: res.data as any,
      message: res.errors?.[0]?.message,
    };
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL as string }) });
    const tag = `vis-${randomUUID().slice(0, 8)}`;
    orgId = (await prisma.organization.create({ data: { name: tag, urlKey: tag } })).id;
    for (const who of EVERYONE) {
      const user = await prisma.user.create({
        data: { displayName: who, email: `${who}-${tag}@example.com`, initials: 'T', name: who },
      });
      users[who] = user.id;
      await prisma.organizationMember.create({
        data: { organizationId: orgId, role: PEOPLE[who], userId: user.id },
      });
    }
    for (const [i, name] of ['open', 'secret', 'vault'].entries()) {
      const team = await prisma.team.create({
        data: {
          displayName: name,
          key: `V${i}`,
          name,
          organizationId: orgId,
          private: name !== 'open',
        },
      });
      teams[name] = team.id;
    }
    await prisma.teamMembership.create({
      data: { teamId: teams.secret, userId: users.teamMember },
    });
    initiativeId = (await prisma.initiative.create({ data: { name: tag, organizationId: orgId } }))
      .id;
    const state = await prisma.workflowState.create({
      data: { color: '#000', name: 'Todo', position: 0, teamId: teams.open, type: 'unstarted' },
    });

    for (const [i, kind] of KINDS.entries()) {
      const project = await prisma.project.create({
        data: {
          leadId: users.lead,
          members: { create: { userId: users.joined } },
          name: kind,
          organizationId: orgId,
          slugId: `${tag}-${kind}`,
          teams: { create: PROJECTS[kind].teams.map(t => ({ teamId: teams[t] })) },
        },
      });
      const projectId = project.id;
      await prisma.initiativeProject.create({ data: { initiativeId, projectId } });
      const [milestone, update, document, file, issue] = [
        await prisma.projectMilestone.create({ data: { name: kind, projectId } }),
        await prisma.projectUpdate.create({
          data: { body: kind, bodyData: {}, health: 'onTrack', projectId, userId: users.lead },
        }),
        await prisma.document.create({
          data: { creatorId: users.lead, organizationId: orgId, projectId, title: kind },
        }),
        await prisma.file.create({
          data: {
            key: `${tag}-${kind}`,
            mimeType: 'image/png',
            name: kind,
            projectId,
            size: 1,
            uploaderId: users.lead,
            url: `/${kind}`,
          },
        }),
        // In the public team, so everyone sees the issue whatever its project.
        await prisma.issue.create({
          data: {
            identifier: `V0-${i + 1}`,
            number: i + 1,
            organizationId: orgId,
            projectId,
            stateId: state.id,
            teamId: teams.open,
            title: kind,
          },
        }),
      ];
      ids[kind] = {
        document: document.id,
        file: file.key,
        issue: issue.id,
        milestone: milestone.id,
        project: projectId,
        update: update.id,
      };
    }
  });

  afterAll(async () => {
    if (orgId) {
      await prisma.file.deleteMany({ where: { project: { organizationId: orgId } } });
      await prisma.issue.deleteMany({ where: { organizationId: orgId } });
      await prisma.syncAction.deleteMany({ where: { organizationId: orgId } });
      await prisma.project.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.delete({ where: { id: orgId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(users) } } });
    }
    await prisma?.$disconnect();
  });

  describe.each(EVERYONE)('%s', who => {
    const expected = visibleTo(who);
    const hidden = KINDS.filter(kind => !expected.includes(kind));

    it('bootstrap', async () => {
      const data = await sync().getBootstrapData(orgId, () =>
        getSyncVisibility(prisma, users[who], orgId),
      );
      const e = data as unknown as Record<string, Array<{ id: string; projectId: string }>>;
      expect(
        kinds(
          'project',
          e.projects.map(p => p.id),
        ),
      ).toEqual(expected);
      expect(
        kinds(
          'update',
          e.projectUpdates.map(p => p.id),
        ),
      ).toEqual(expected);
      expect(
        kinds(
          'milestone',
          e.projectMilestones.map(p => p.id),
        ),
      ).toEqual(expected);
      expect(
        kinds(
          'document',
          e.documents.map(p => p.id),
        ),
      ).toEqual(expected);
      expect(
        kinds(
          'project',
          e.initiativeProjects.map(p => p.projectId),
        ),
      ).toEqual(expected);
    });

    it('single and list reads', async () => {
      const list = await run(who, '{ projects { nodes { id } totalCount } documents { id } }');
      expect(
        kinds(
          'project',
          list.data.projects.nodes.map((p: { id: string }) => p.id),
        ),
      ).toEqual(expected);
      expect(list.data.projects.totalCount).toBe(expected.length);
      expect(
        kinds(
          'document',
          list.data.documents.map((d: { id: string }) => d.id),
        ),
      ).toEqual(expected);
      for (const kind of KINDS) {
        const single = await run(who, 'query ($id: ID!) { project(id: $id) { name } }', {
          id: ids[kind].project,
        });
        expect([kind, single.data?.project?.name, single.code]).toEqual(
          expected.includes(kind) ? [kind, kind, undefined] : [kind, undefined, 'NOT_FOUND'],
        );
        const doc = await run(who, 'query ($id: ID!) { document(id: $id) { title } }', {
          id: ids[kind].document,
        });
        expect([kind, doc.data?.document?.title]).toEqual([
          kind,
          expected.includes(kind) ? kind : undefined,
        ]);
      }
    });

    it('initiatives', async () => {
      const { data } = await run(
        who,
        'query ($id: ID!) { initiative(id: $id) { projects { id } } }',
        {
          id: initiativeId,
        },
      );
      expect(
        kinds(
          'project',
          data.initiative.projects.map((p: { id: string }) => p.id),
        ),
      ).toEqual(expected);
    });

    it('the project of an issue they can see', async () => {
      // A workspace guest reads no issue of a team they are not on.
      const vis = await getSyncVisibility(prisma, users[who], orgId);
      const ctx = contextFor(who);
      for (const kind of KINDS) {
        const issue = await prisma.issue.findUniqueOrThrow({ where: { id: ids[kind].issue } });
        const project = await resolvers.Issue.project(issue as never, {}, ctx as never);
        expect([kind, (project as { name?: string } | null)?.name]).toEqual([
          kind,
          expected.includes(kind) ? kind : undefined,
        ]);
      }
      expect(kinds('project', vis.hiddenProjectIds)).toEqual([...hidden].sort());
    });

    it('burn-up, attachments and favourites', async () => {
      for (const kind of KINDS) {
        const seen = expected.includes(kind);
        const burnup = await run(
          who,
          'query ($id: ID!) { projectBurnup(projectId: $id) { projectId } }',
          { id: ids[kind].project },
        );
        expect([kind, burnup.data?.projectBurnup?.projectId]).toEqual([
          kind,
          seen ? ids[kind].project : undefined,
        ]);
        const file = await new FileService(prisma).findByKeyInOrg(
          ids[kind].file,
          orgId,
          users[who],
        );
        expect([kind, Boolean(file)]).toEqual([kind, seen]);
        const pin = new FavoriteService(prisma).create(orgId, users[who], {
          entityId: ids[kind].project,
          entityType: 'Project',
        });
        expect([
          kind,
          await pin.then(
            () => true,
            () => false,
          ),
        ]).toEqual([kind, seen]);
      }
    });

    it('mutations by id say NOT_FOUND and change nothing', async () => {
      if (who === 'guest') {
        return; // Refused for their role before the project is looked at.
      }
      const vars = (kind: Kind) => ({
        document: ids[kind].document,
        milestone: ids[kind].milestone,
        project: ids[kind].project,
        update: ids[kind].update,
        user: users[who],
      });
      const mutations = {
        addMember: 'projectAddMember(projectId: $project, userId: $user)',
        archive: 'projectArchive(id: $project)',
        archiveDocument: 'documentArchive(id: $document)',
        createMilestone: 'projectMilestoneCreate(input: { projectId: $project, name: "x" })',
        createUpdate:
          'projectUpdateCreate(input: { projectId: $project, body: "x", bodyData: {}, health: "onTrack" })',
        deleteMilestone: 'projectMilestoneDelete(id: $milestone)',
        deleteProject: 'projectDelete(id: $project)',
        editUpdate: 'projectUpdateUpdate(id: $update, input: { body: "x" })',
        rename: 'projectUpdate(id: $project, input: { name: "x" })',
        renameDocument: 'documentUpdate(id: $document, input: { title: "x" })',
      };
      for (const kind of hidden) {
        for (const [name, call] of Object.entries(mutations)) {
          const used = Object.keys(vars(kind)).filter(v => call.includes(`$${v}`));
          const res = await run(
            who,
            `mutation (${used.map(v => `$${v}: ID!`).join(', ')}) { ${call} { success } }`,
            Object.fromEntries(used.map(v => [v, vars(kind)[v as keyof ReturnType<typeof vars>]])),
          );
          expect([kind, name, res.code]).toEqual([kind, name, 'NOT_FOUND']);
        }
        const after = await prisma.project.findUniqueOrThrow({
          include: { milestones: true, updates: true },
          where: { id: ids[kind].project },
        });
        expect(after).toMatchObject({ archivedAt: null, name: kind });
        expect([after.milestones.length, after.updates.length]).toEqual([1, 1]);
      }
    });
  });

  it('delta and live filtering give each person the same answer', async () => {
    const rows = KINDS.flatMap((kind, i) => {
      const at = { createdAt: new Date(), organizationId: orgId, xactId: BigInt(1) };
      const { document, milestone, project, update } = ids[kind];
      const row = (n: number, modelName: string, modelId: string, data: object) =>
        ({ ...at, action: 'U', data, id: BigInt(i * 10 + n), modelId, modelName }) as SyncActionRow;
      return [
        row(0, 'Project', project, { id: project, name: kind }),
        row(1, 'ProjectUpdate', update, { body: kind, id: update, projectId: project }),
        row(2, 'ProjectMilestone', milestone, { id: milestone, name: kind, projectId: project }),
        row(3, 'Document', document, {
          id: document,
          projectId: project,
          teamId: null,
          title: kind,
        }),
        row(4, 'InitiativeProject', project, { id: project, initiativeId, projectId: project }),
      ];
    });
    for (const who of EVERYONE) {
      const visibility = await getSyncVisibility(prisma, users[who], orgId);
      const out = await sync().filterVisibleActions(rows, visibility);
      const expected = visibleTo(who);
      const upserts = out.filter(r => r.action === 'U');
      for (const [model, key] of [
        ['Project', 'project'],
        ['ProjectUpdate', 'update'],
        ['ProjectMilestone', 'milestone'],
        ['Document', 'document'],
        ['InitiativeProject', 'project'],
      ] as const) {
        const got = upserts.filter(r => r.modelName === model).map(r => r.modelId);
        expect([who, model, kinds(key, got)]).toEqual([who, model, expected]);
      }
      // What is left for a hidden project is a bare removal.
      for (const kind of KINDS.filter(k => !expected.includes(k))) {
        expect(JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? `${v}` : v))).not.toContain(
          `"${kind}"`,
        );
        expect(out).toContainEqual(
          expect.objectContaining({
            action: 'D',
            data: { hidden: true },
            modelId: ids[kind].project,
          }),
        );
      }
    }
  });

  it('counts only the issues the viewer can see, in the number, the list and the burn-up', async () => {
    const state = await prisma.workflowState.create({
      data: { color: '#000', name: 'Done', position: 1, teamId: teams.secret, type: 'completed' },
    });
    const secret = await prisma.issue.create({
      data: {
        completedAt: new Date(),
        identifier: 'V1-1',
        number: 1,
        organizationId: orgId,
        projectId: ids.mixed.project,
        stateId: state.id,
        teamId: teams.secret,
        title: 'secret',
      },
    });
    const read = async (who: Person) => {
      const { data } = await run(
        who,
        `query ($id: ID!) {
          project(id: $id) { progress scope issues { id } progressHistory { issueCount } }
          projectBurnup(projectId: $id) { points { scope } }
        }`,
        { id: ids.mixed.project },
      );
      return [
        data.project.progress,
        data.project.scope,
        data.project.issues.length,
        data.projectBurnup.points.at(-1).scope,
      ];
    };
    expect(await read('teamMember')).toEqual([0.5, 2, 2, 2]);
    expect(await read('outsider')).toEqual([0, 1, 1, 1]);
    // An admin outside the team follows the same rule as for the team's issues.
    expect(await read('admin')).toEqual([0, 1, 1, 1]);
    await prisma.issue.delete({ where: { id: secret.id } });
  });

  it('does not strand an admin who gives a project only private teams', async () => {
    const { context, data } = await run(
      'teamMember',
      'mutation ($input: ProjectCreateInput!) { projectCreate(input: $input) { project { id } } }',
      { input: { name: 'made', teamIds: [teams.secret] } },
    );
    expect(context.services.webhook.dispatchEvent).not.toHaveBeenCalled();
    const { id } = data.projectCreate.project;

    // An outsider joins it as a member of a public team, then its last public team goes.
    await prisma.projectTeam.create({ data: { projectId: id, teamId: teams.open } });
    const removed = await run(
      'admin',
      'mutation ($p: ID!, $t: ID!) { projectRemoveTeam(projectId: $p, teamId: $t) { success } }',
      { p: id, t: teams.open },
    );
    expect(removed.data.projectRemoveTeam.success).toBe(true);
    const seenBy = async (who: Person) =>
      (await run(who, 'query ($id: ID!) { project(id: $id) { id } }', { id })).code ?? 'ok';
    expect(await seenBy('admin')).toBe('ok');
    expect(await seenBy('outsider')).toBe('NOT_FOUND');
    await prisma.project.delete({ where: { id } });
  });

  it('cannot be linked, unlinked or filed into by someone who cannot see it', async () => {
    const hidden = ids.privateOnly.project;
    const link = `mutation ($i: ID!, $p: ID!) {
      initiativeAddProject(initiativeId: $i, projectId: $p) { success }
    }`;
    const answer = async (p: string) => {
      const { code, message } = await run('outsider', link, { i: initiativeId, p });
      return [code, message];
    };
    expect(await answer(hidden)).toEqual(await answer(randomUUID()));
    expect((await answer(hidden))[0]).toBe('BAD_USER_INPUT');
    const created = await run(
      'outsider',
      'mutation ($input: InitiativeCreateInput!) { initiativeCreate(input: $input) { success } }',
      { input: { name: 'probe', projectIds: [hidden] } },
    );
    expect(created.code).toBeDefined();
    expect(await prisma.initiative.count({ where: { name: 'probe', organizationId: orgId } })).toBe(
      0,
    );

    await run(
      'outsider',
      `mutation ($i: ID!, $p: ID!) {
        initiativeRemoveProject(initiativeId: $i, projectId: $p) { success }
      }`,
      { i: initiativeId, p: hidden },
    );
    expect(await prisma.initiativeProject.count({ where: { projectId: hidden } })).toBe(1);

    // An issue the mover can edit, so only the project stands in the way.
    const membership = await prisma.teamMembership.create({
      data: { teamId: teams.open, userId: users.outsider },
    });
    const refile = (projectId: string) =>
      run(
        'outsider',
        `mutation ($id: ID!, $p: ID!) { issueUpdate(id: $id, input: { projectId: $p }) { success } }`,
        { id: ids.teamless.issue, p: projectId },
      );
    const [refused, missing] = [await refile(hidden), await refile(randomUUID())];
    expect(refused.code).toBe('BAD_USER_INPUT');
    expect([refused.code, refused.message]).toEqual([missing.code, missing.message]);
    await prisma.teamMembership.delete({ where: { id: membership.id } });
  });

  it('leaves it out of health rollups and names it nowhere in insights', async () => {
    await prisma.project.update({
      data: { health: 'offTrack', healthUpdatedAt: new Date(Date.now() + 60_000) },
      where: { id: ids.privateOnly.project },
    });
    const health = async (who: Person) => {
      const { data } = await run(
        who,
        '{ initiativeHealthRollups { initiativeId health reasons { projectId } } }',
      );
      return data.initiativeHealthRollups[0];
    };
    expect(JSON.stringify(await health('teamMember'))).toContain(ids.privateOnly.project);
    expect(JSON.stringify(await health('outsider'))).not.toContain(ids.privateOnly.project);

    const labels = async (who: Person) => {
      const { data } = await run(
        who,
        '{ insights(measure: "count", slice: "project") { rows { label } } }',
      );
      return data.insights.rows.map((r: { label: string }) => r.label);
    };
    expect(await labels('teamMember')).toContain('privateOnly');
    expect(await labels('outsider')).not.toContain('privateOnly');
    expect(await labels('outsider')).toContain('mixed');
  });

  it('refuses a new project in a private team the caller cannot see', async () => {
    const res = await run(
      'outsider',
      'mutation ($input: ProjectCreateInput!) { projectCreate(input: $input) { success } }',
      { input: { name: 'x', teamIds: [teams.secret] } },
    );
    expect([res.code, res.message]).toEqual(['NOT_FOUND', 'One or more teams not found']);
  });

  it('is not regained by a project member removed from the workspace and invited back', async () => {
    const organization = new OrganizationService(prisma);
    const actor = { role: 'owner', userId: users.owner };
    await organization.removeMember(orgId, users.joined, actor);
    await prisma.organizationMember.create({
      data: { organizationId: orgId, role: 'guest', userId: users.joined },
    });
    const { data } = await run('joined', '{ projects { nodes { id } } }');
    expect(
      kinds(
        'project',
        data.projects.nodes.map((p: { id: string }) => p.id),
      ),
    ).toEqual(visibleTo('outsider'));
  });

  it('exports the comments of every issue', async () => {
    const comment = await prisma.comment.create({
      data: { authorId: users.lead, body: 'exported', issueId: ids.mixed.issue },
    });
    const service = new ImportService(prisma, new IssueService(prisma));
    const { issues } = (await service.exportData(orgId)) as {
      issues: Array<{ comments: object[]; identifier: string }>;
    };
    expect(issues.flatMap(i => i.comments)).toMatchObject([
      { author: { name: 'lead' }, body: 'exported' },
    ]);
    await prisma.comment.delete({ where: { id: comment.id } });
  });

  it('follows changes of team privacy and membership at once', async () => {
    const seen = async () =>
      kinds(
        'project',
        (await run('outsider', '{ projects { nodes { id } } }')).data.projects.nodes.map(
          (p: { id: string }) => p.id,
        ),
      );
    const before = visibleTo('outsider');
    expect(await seen()).toEqual(before);
    await prisma.team.update({ data: { private: false }, where: { id: teams.secret } });
    expect(await seen()).toEqual([...KINDS].sort());
    await prisma.team.update({ data: { private: true }, where: { id: teams.secret } });
    const membership = await prisma.teamMembership.create({
      data: { teamId: teams.vault, userId: users.outsider },
    });
    expect(await seen()).toEqual([...before, 'twoPrivate'].sort());
    await prisma.teamMembership.delete({ where: { id: membership.id } });
    expect(await seen()).toEqual(before);
  });
});
