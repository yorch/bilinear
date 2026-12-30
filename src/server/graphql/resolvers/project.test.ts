import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import { TEST_ORG, TEST_TEAM, TEST_USER, TEST_USER_2 } from '../../../test/fixtures';
import { ProjectService, ProjectValidationError } from '../../services/project.service';
import { TeamCrossOrgError, TeamNotFoundError } from '../../services/team.service';
import { projectResolvers } from './project';

const TEST_PROJECT = {
  archivedAt: null,
  color: null,
  createdAt: new Date('2026-02-01T00:00:00Z'),
  creatorId: TEST_USER.id,
  description: '',
  health: null,
  icon: null,
  id: '00000000-0000-0000-0000-000000000900',
  leadId: null,
  name: 'Test Project',
  organizationId: TEST_ORG.id,
  statusType: 'planned',
  targetDate: null,
  trashed: false,
  updatedAt: new Date('2026-02-01T00:00:00Z'),
};

const TEST_MILESTONE = {
  createdAt: new Date('2026-02-01T00:00:00Z'),
  id: '00000000-0000-0000-0000-000000000901',
  name: 'Milestone 1',
  projectId: TEST_PROJECT.id,
  sortOrder: 0,
  targetDate: null,
  updatedAt: new Date('2026-02-01T00:00:00Z'),
};

const TEST_PROJECT_UPDATE = {
  body: 'update body',
  bodyData: {},
  createdAt: new Date('2026-02-01T00:00:00Z'),
  health: 'onTrack',
  id: '00000000-0000-0000-0000-000000000902',
  projectId: TEST_PROJECT.id,
  updatedAt: new Date('2026-02-01T00:00:00Z'),
  userId: TEST_USER.id,
};

// `MockGraphQLContext` (src/test/context-mock.ts) doesn't wire up
// `ProjectService` — only resolvers that were already under test when that
// mock was built are registered there. Rather than touching shared test
// infra (out of scope for this sweep), build a superset context here that
// adds a real `ProjectService` instance over the same mock Prisma client.
type CtxWithProject = MockGraphQLContext & {
  services: MockGraphQLContext['services'] & { project: ProjectService };
};

function createCtx(
  overrides?: Partial<{ orgId: string | null; orgRole: string | null; userId: string | null }>,
): CtxWithProject {
  const base = createMockContext(overrides);
  // Visibility scope: nothing hidden unless a test says so.
  base.prisma.team.findMany.mockResolvedValue([]);
  base.prisma.teamMemberRole.findMany.mockResolvedValue([]);
  return {
    ...base,
    services: { ...base.services, project: new ProjectService(base.prisma as never) },
  };
}

describe('projectResolvers', () => {
  let ctx: CtxWithProject;

  beforeEach(() => {
    ctx = createCtx();
  });

  describe('Mutation.projectCreate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectCreate,
        { input: { name: 'New Project' } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when a teamId does not exist', async () => {
      vi.spyOn(ctx.services.team, 'assertAllInOrg').mockRejectedValue(new TeamNotFoundError());

      await testAuthGuard(
        projectResolvers.Mutation.projectCreate,
        { input: { name: 'New Project', teamIds: ['missing-team'] } },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when a teamId belongs to a different org', async () => {
      vi.spyOn(ctx.services.team, 'assertAllInOrg').mockRejectedValue(new TeamCrossOrgError());

      await testAuthGuard(
        projectResolvers.Mutation.projectCreate,
        { input: { name: 'New Project', teamIds: [TEST_TEAM.id] } },
        ctx,
        'FORBIDDEN',
      );
    });

    it('remaps ProjectValidationError to BAD_USER_INPUT', async () => {
      vi.spyOn(ctx.services.project, 'create').mockRejectedValue(
        new ProjectValidationError('description too long'),
      );

      await testAuthGuard(
        projectResolvers.Mutation.projectCreate,
        { input: { name: 'New Project' } },
        ctx,
        'BAD_USER_INPUT',
      );
    });
  });

  describe('Mutation.projectUpdate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdate,
        { id: TEST_PROJECT.id, input: { name: 'Renamed' } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdate,
        { id: 'missing', input: { name: 'Renamed' } },
        ctx,
        'NOT_FOUND',
      );
    });

    it('remaps ProjectValidationError to BAD_USER_INPUT', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      vi.spyOn(ctx.services.project, 'update').mockRejectedValue(
        new ProjectValidationError('description too long'),
      );

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdate,
        { id: TEST_PROJECT.id, input: { description: 'x'.repeat(100000) } },
        ctx,
        'BAD_USER_INPUT',
      );
    });
  });

  describe('Mutation.projectArchive', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectArchive,
        { id: TEST_PROJECT.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectArchive,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectUnarchive', () => {
    it('throws NOT_FOUND when the project belongs to another org', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue({
        ...TEST_PROJECT,
        organizationId: 'other-org',
      });

      await testAuthGuard(
        projectResolvers.Mutation.projectUnarchive,
        { id: TEST_PROJECT.id },
        ctx,
        'NOT_FOUND',
      );
    });

    it('clears archivedAt and creates a SyncAction so other clients see it', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue({
        ...TEST_PROJECT,
        archivedAt: new Date(),
      });
      ctx.prisma.project.update.mockResolvedValue(TEST_PROJECT);
      vi.spyOn(ctx.services.initiative, 'getInitiativesForProject').mockResolvedValue([]);
      const createSyncAction = vi.spyOn(ctx.services.sync, 'createSyncAction');

      const res = await projectResolvers.Mutation.projectUnarchive(
        null,
        { id: TEST_PROJECT.id },
        ctx as never,
      );

      expect(ctx.prisma.project.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { archivedAt: null } }),
      );
      expect(createSyncAction).toHaveBeenCalledWith(
        TEST_ORG.id,
        'U',
        'Project',
        TEST_PROJECT.id,
        TEST_PROJECT,
      );
      expect(res.lastSyncId).toBe('1');
    });
  });

  describe('Mutation.projectDelete', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectDelete,
        { id: TEST_PROJECT.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectDelete,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectAddMember', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectAddMember,
        { projectId: TEST_PROJECT.id, userId: TEST_USER_2.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectAddMember,
        { projectId: 'missing', userId: TEST_USER_2.id },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller lacks an org membership role', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      // requireOrgRole reads AuthContext.orgRole, resolved once per request by
      // extractAuthContext — there is no second membership lookup to mock.
      ctx.orgRole = null;

      await testAuthGuard(
        projectResolvers.Mutation.projectAddMember,
        { projectId: TEST_PROJECT.id, userId: TEST_USER_2.id },
        ctx,
        'FORBIDDEN',
      );
    });

    it('throws NOT_FOUND when the target user is not an org member', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      ctx.prisma.organizationMember.findUnique.mockResolvedValueOnce({ role: 'admin' });
      vi.spyOn(ctx.services.organization, 'isMember').mockResolvedValue(false);

      await testAuthGuard(
        projectResolvers.Mutation.projectAddMember,
        { projectId: TEST_PROJECT.id, userId: 'not-a-member' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectAddTeam', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectAddTeam,
        { projectId: TEST_PROJECT.id, teamId: TEST_TEAM.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectAddTeam,
        { projectId: 'missing', teamId: TEST_TEAM.id },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller lacks an org membership role', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      // requireOrgRole reads AuthContext.orgRole, resolved once per request by
      // extractAuthContext — there is no second membership lookup to mock.
      ctx.orgRole = null;

      await testAuthGuard(
        projectResolvers.Mutation.projectAddTeam,
        { projectId: TEST_PROJECT.id, teamId: TEST_TEAM.id },
        ctx,
        'FORBIDDEN',
      );
    });

    it('throws NOT_FOUND when the team does not exist in this org', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      ctx.prisma.organizationMember.findUnique.mockResolvedValue({ role: 'admin' });
      ctx.prisma.team.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectAddTeam,
        { projectId: TEST_PROJECT.id, teamId: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectRemoveMember', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveMember,
        { projectId: TEST_PROJECT.id, userId: TEST_USER_2.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveMember,
        { projectId: 'missing', userId: TEST_USER_2.id },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller lacks an org membership role', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      // requireOrgRole reads AuthContext.orgRole, resolved once per request by
      // extractAuthContext — there is no second membership lookup to mock.
      ctx.orgRole = null;

      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveMember,
        { projectId: TEST_PROJECT.id, userId: TEST_USER_2.id },
        ctx,
        'FORBIDDEN',
      );
    });
  });

  describe('Mutation.projectRemoveTeam', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveTeam,
        { projectId: TEST_PROJECT.id, teamId: TEST_TEAM.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveTeam,
        { projectId: 'missing', teamId: TEST_TEAM.id },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws FORBIDDEN when the caller lacks an org membership role', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      // requireOrgRole reads AuthContext.orgRole, resolved once per request by
      // extractAuthContext — there is no second membership lookup to mock.
      ctx.orgRole = null;

      await testAuthGuard(
        projectResolvers.Mutation.projectRemoveTeam,
        { projectId: TEST_PROJECT.id, teamId: TEST_TEAM.id },
        ctx,
        'FORBIDDEN',
      );
    });
  });

  describe('Mutation.projectMilestoneCreate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneCreate,
        { input: { name: 'M1', projectId: TEST_PROJECT.id } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneCreate,
        { input: { name: 'M1', projectId: 'missing' } },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectMilestoneDelete', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneDelete,
        { id: TEST_MILESTONE.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the milestone does not exist', async () => {
      ctx.prisma.projectMilestone.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneDelete,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws NOT_FOUND when the parent project belongs to a different org', async () => {
      ctx.prisma.projectMilestone.findUnique.mockResolvedValue(TEST_MILESTONE);
      ctx.prisma.project.findUnique.mockResolvedValue({
        ...TEST_PROJECT,
        organizationId: 'other-org',
      });

      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneDelete,
        { id: TEST_MILESTONE.id },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectMilestoneUpdate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneUpdate,
        { id: TEST_MILESTONE.id, input: { name: 'Renamed' } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the milestone does not exist', async () => {
      ctx.prisma.projectMilestone.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectMilestoneUpdate,
        { id: 'missing', input: { name: 'Renamed' } },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectUpdateCreate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateCreate,
        { input: { body: 'x', bodyData: {}, health: 'onTrack', projectId: TEST_PROJECT.id } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateCreate,
        { input: { body: 'x', bodyData: {}, health: 'onTrack', projectId: 'missing' } },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('limits on a project update', () => {
    it('projectUpdateCreate answers BAD_USER_INPUT for a health the form does not offer', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateCreate,
        { input: { body: 'x', bodyData: {}, health: 'excellent', projectId: TEST_PROJECT.id } },
        ctx,
        'BAD_USER_INPUT',
      );
      expect(ctx.prisma.projectUpdate.create).not.toHaveBeenCalled();
    });

    it('projectUpdateUpdate answers BAD_USER_INPUT for an over-long body', async () => {
      ctx.prisma.projectUpdate.findUnique.mockResolvedValue({
        ...TEST_PROJECT_UPDATE,
        userId: TEST_USER.id,
      });
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateUpdate,
        { id: TEST_PROJECT_UPDATE.id, input: { body: 'a'.repeat(100_001) } },
        ctx,
        'BAD_USER_INPUT',
      );
      expect(ctx.prisma.projectUpdate.update).not.toHaveBeenCalled();
    });
  });

  describe('Mutation.projectUpdateDelete', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateDelete,
        { id: TEST_PROJECT_UPDATE.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project update does not exist', async () => {
      ctx.prisma.projectUpdate.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateDelete,
        { id: 'missing' },
        ctx,
        'NOT_FOUND',
      );
    });

    it('throws NOT_FOUND when the parent project belongs to a different org', async () => {
      ctx.prisma.projectUpdate.findUnique.mockResolvedValue(TEST_PROJECT_UPDATE);
      ctx.prisma.project.findUnique.mockResolvedValue({
        ...TEST_PROJECT,
        organizationId: 'other-org',
      });

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateDelete,
        { id: TEST_PROJECT_UPDATE.id },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Mutation.projectUpdateUpdate', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateUpdate,
        { id: TEST_PROJECT_UPDATE.id, input: { body: 'edited' } },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project update does not exist', async () => {
      ctx.prisma.projectUpdate.findUnique.mockResolvedValue(null);

      await testAuthGuard(
        projectResolvers.Mutation.projectUpdateUpdate,
        { id: 'missing', input: { body: 'edited' } },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Query.project', () => {
    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Query.project,
        { id: TEST_PROJECT.id },
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });

    it('throws NOT_FOUND when the project does not exist', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue(null);

      await testAuthGuard(projectResolvers.Query.project, { id: 'missing' }, ctx, 'NOT_FOUND');
    });

    it('throws NOT_FOUND for cross-org access', async () => {
      ctx.prisma.project.findUnique.mockResolvedValue({
        ...TEST_PROJECT,
        organizationId: 'other-org',
      });

      await testAuthGuard(
        projectResolvers.Query.project,
        { id: TEST_PROJECT.id },
        ctx,
        'NOT_FOUND',
      );
    });
  });

  describe('Query.projects', () => {
    it('forwards archivedOnly and defaults both archive flags to false', async () => {
      const spy = vi.spyOn(ctx.services.project, 'findByOrgId').mockResolvedValue([]);
      await projectResolvers.Query.projects(null, { archivedOnly: true }, ctx as never);
      expect(spy).toHaveBeenLastCalledWith(TEST_ORG.id, false, undefined, true, []);
      await projectResolvers.Query.projects(null, {}, ctx as never);
      expect(spy).toHaveBeenLastCalledWith(TEST_ORG.id, false, undefined, false, []);
    });

    it('throws UNAUTHENTICATED when not logged in', async () => {
      await testAuthGuard(
        projectResolvers.Query.projects,
        {},
        createCtx({ orgId: null, userId: null }),
        'UNAUTHENTICATED',
      );
    });
  });

  describe('workspace guests', () => {
    it('cannot run any project mutation', async () => {
      const guest = createCtx({ orgRole: 'guest' });
      for (const mutation of Object.values(projectResolvers.Mutation)) {
        await testAuthGuard(mutation, { id: TEST_PROJECT.id, input: {} }, guest, 'FORBIDDEN');
      }
    });
  });

  describe('status update authorship', () => {
    const { projectUpdateDelete, projectUpdateUpdate } = projectResolvers.Mutation;

    function seed(c: CtxWithProject) {
      c.prisma.projectUpdate.findUnique.mockResolvedValue({
        ...TEST_PROJECT_UPDATE,
        userId: TEST_USER_2.id,
      });
      c.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      c.prisma.projectUpdate.update.mockResolvedValue(TEST_PROJECT_UPDATE);
      return c;
    }

    it('only the author may edit, not even an admin', async () => {
      const args = { id: TEST_PROJECT_UPDATE.id, input: { body: 'reworded' } };
      await testAuthGuard(
        projectUpdateUpdate,
        args,
        seed(createCtx({ orgRole: 'admin' })),
        'FORBIDDEN',
      );
      const author = seed(createCtx({ orgRole: 'member', userId: TEST_USER_2.id }));
      expect((await projectUpdateUpdate(null, args, author as never)).success).toBe(true);
    });

    it('the author or an admin may delete, another member may not', async () => {
      const args = { id: TEST_PROJECT_UPDATE.id };
      const member = seed(createCtx({ orgRole: 'member' }));
      await testAuthGuard(projectUpdateDelete, args, member, 'FORBIDDEN');
      expect(member.prisma.projectUpdate.update).not.toHaveBeenCalled();
      for (const allowed of [
        createCtx({ orgRole: 'admin' }),
        createCtx({ orgRole: 'member', userId: TEST_USER_2.id }),
      ]) {
        expect((await projectUpdateDelete(null, args, seed(allowed) as never)).success).toBe(true);
      }
    });
  });

  describe('projectUpdateCreate broadcast', () => {
    async function post(health: string) {
      ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
      ctx.prisma.projectUpdate.create.mockResolvedValue({ ...TEST_PROJECT_UPDATE, health });
      ctx.prisma.project.update.mockResolvedValue({ ...TEST_PROJECT, health });
      const emit = vi.spyOn(ctx.services.sync, 'createSyncAction');
      await projectResolvers.Mutation.projectUpdateCreate(
        null,
        {
          input: { body: 'x', bodyData: {}, health, projectId: TEST_PROJECT.id } as never,
        },
        ctx as never,
      );
      return emit.mock.calls.map(([, action, model, , data]) => [
        action,
        model,
        (data as { health: string }).health,
      ]);
    }

    it('also sends the project when a health was reported', async () => {
      expect(await post('atRisk')).toEqual([
        ['I', 'ProjectUpdate', 'atRisk'],
        ['U', 'Project', 'atRisk'],
      ]);
    });

    it('sends only the update otherwise', async () => {
      expect(await post('')).toEqual([['I', 'ProjectUpdate', '']]);
    });
  });

  describe('private teams reached through a project', () => {
    const HIDDEN = '00000000-0000-0000-0000-0000000000f1';

    beforeEach(() => {
      ctx = createCtx({ orgRole: 'member' });
      ctx.prisma.team.findMany.mockResolvedValue([
        { id: HIDDEN, memberships: [], organizationId: TEST_ORG.id },
      ]);
      ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
    });

    it('Project.issues leaves out their issues', async () => {
      ctx.prisma.issue.findMany.mockResolvedValue([]);
      await projectResolvers.Project.issues(TEST_PROJECT as never, {}, ctx as never);
      const { AND } = ctx.prisma.issue.findMany.mock.calls[0][0].where;
      expect(AND).toContainEqual({ AND: [{ teamId: { notIn: [HIDDEN] } }] });
    });

    it('Project.teams leaves them out for a member', async () => {
      ctx.prisma.projectTeam.findMany.mockResolvedValue([
        { team: { id: HIDDEN, organizationId: TEST_ORG.id } },
        { team: { id: TEST_TEAM.id, organizationId: TEST_ORG.id } },
      ]);
      const teams = await projectResolvers.Project.teams(TEST_PROJECT as never, {}, ctx as never);
      expect(teams.map(t => t.id)).toEqual([TEST_TEAM.id]);
      // That there is another is said; which one is not.
      expect(
        await projectResolvers.Project.hiddenTeamCount(TEST_PROJECT as never, {}, ctx as never),
      ).toBe(1);
    });

    it('answers NOT_FOUND for an id that is not one, without asking the database', async () => {
      await testAuthGuard(projectResolvers.Query.project, { id: 'apollo' }, ctx, 'NOT_FOUND');
      expect(ctx.prisma.project.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['only private teams', [true, true], true],
      ['a public team too', [true, false], false],
      ['no team', [], false],
    ])(
      'project.updated with %s reaches org-wide hooks: not when all are private',
      async (_c, flags, scoped) => {
        ctx.prisma.project.findUnique.mockResolvedValue(TEST_PROJECT);
        ctx.prisma.project.update.mockResolvedValue(TEST_PROJECT);
        const teams = flags.map((isPrivate, i) => ({ id: `t${i}`, private: isPrivate }));
        vi.spyOn(ctx.services.project, 'getTeams').mockResolvedValue(teams as never);
        const one = vi.spyOn(ctx.services.webhook, 'dispatchEvent');
        const many = vi.fn(async () => []);
        Object.assign(ctx.services.webhook, { dispatchEvents: many });
        await projectResolvers.Mutation.projectUpdate(
          null,
          { id: TEST_PROJECT.id, input: { name: 'n' } },
          ctx as never,
        );
        await vi.waitFor(() => expect(one.mock.calls.length + many.mock.calls.length).toBe(1));
        expect(one).toHaveBeenCalledTimes(scoped ? 0 : 1);
        if (scoped) {
          const items = (many.mock.calls as unknown as [string, string, object[]][])[0][2];
          expect(items).toEqual(
            teams.map(t => ({ data: TEST_PROJECT, teamId: t.id, teamScopedOnly: true })),
          );
        }
      },
    );
  });
});
