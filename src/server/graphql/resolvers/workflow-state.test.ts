import { GraphQLError } from 'graphql';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WorkflowStateType } from '../../../generated/prisma';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import { DEFAULT_WORKFLOW_STATES, TEST_TEAM, TEST_TEAM_MEMBERSHIP } from '../../../test/fixtures';
import { workflowStateResolvers } from './workflow-state';

describe('workflowStateResolvers', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
    // Default: user is a team member (for auth checks)
    ctx.prisma.teamMembership.findUnique.mockResolvedValue(TEST_TEAM_MEMBERSHIP);
    ctx.prisma.workflowState.findMany.mockResolvedValue([]);
    ctx.prisma.issue.count.mockResolvedValue(0);
  });

  describe('Mutation.workflowStateCreate', () => {
    it('creates a workflow state when user is team member', async () => {
      const newState = DEFAULT_WORKFLOW_STATES[0];
      ctx.prisma.workflowState.create.mockResolvedValue(newState);

      const result = await workflowStateResolvers.Mutation.workflowStateCreate(
        null,
        {
          input: {
            color: '#bec2c8',
            name: 'Backlog',
            teamId: TEST_TEAM.id,
            type: 'backlog',
          },
        },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.workflowState).toEqual(newState);
    });

    it('throws BAD_USER_INPUT for invalid state type', async () => {
      try {
        await workflowStateResolvers.Mutation.workflowStateCreate(
          null,
          {
            input: {
              color: '#000',
              name: 'Bad',
              teamId: TEST_TEAM.id,
              type: 'invalid_type' as WorkflowStateType,
            },
          },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
      }
    });

    it('throws UNAUTHENTICATED when not logged in', async () => {
      ctx = createMockContext({ userId: null });

      try {
        await workflowStateResolvers.Mutation.workflowStateCreate(
          null,
          {
            input: {
              color: '#000',
              name: 'Test',
              teamId: TEST_TEAM.id,
              type: 'backlog',
            },
          },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('UNAUTHENTICATED');
      }
    });

    it('throws FORBIDDEN when user is not a team member', async () => {
      ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);

      try {
        await workflowStateResolvers.Mutation.workflowStateCreate(
          null,
          {
            input: {
              color: '#000',
              name: 'Test',
              teamId: TEST_TEAM.id,
              type: 'backlog',
            },
          },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('FORBIDDEN');
      }
    });
  });

  describe('Mutation.workflowStateUpdate', () => {
    it('updates a workflow state when user is team member', async () => {
      const existing = DEFAULT_WORKFLOW_STATES[0];
      const updated = { ...existing, name: 'Updated' };
      ctx.prisma.workflowState.findUnique.mockResolvedValue(existing);
      ctx.prisma.workflowState.update.mockResolvedValue(updated);

      const result = await workflowStateResolvers.Mutation.workflowStateUpdate(
        null,
        {
          id: existing.id,
          input: { name: 'Updated' },
        },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.workflowState.name).toBe('Updated');
    });

    it('throws NOT_FOUND when state does not exist', async () => {
      ctx.prisma.workflowState.findUnique.mockResolvedValue(null);

      try {
        await workflowStateResolvers.Mutation.workflowStateUpdate(
          null,
          { id: 'nonexistent', input: { name: 'Updated' } },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('Mutation.workflowStateArchive', () => {
    it('archives a workflow state when user is team member', async () => {
      const backlogState = DEFAULT_WORKFLOW_STATES[0];
      ctx.prisma.workflowState.findUnique.mockResolvedValue(backlogState);
      ctx.prisma.workflowState.update.mockResolvedValue({
        ...backlogState,
        archivedAt: new Date(),
      });

      const result = await workflowStateResolvers.Mutation.workflowStateArchive(
        null,
        { id: backlogState.id },
        ctx as never,
      );

      expect(result.success).toBe(true);
      expect(result.workflowState.archivedAt).not.toBeNull();
    });

    it('throws NOT_FOUND when state does not exist', async () => {
      ctx.prisma.workflowState.findUnique.mockResolvedValue(null);

      try {
        await workflowStateResolvers.Mutation.workflowStateArchive(
          null,
          { id: 'nonexistent' },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('NOT_FOUND');
      }
    });

    it('throws BAD_USER_INPUT when archiving last completed state', async () => {
      const completedState = DEFAULT_WORKFLOW_STATES[3]; // type: completed
      ctx.prisma.workflowState.findUnique.mockResolvedValue(completedState);
      ctx.prisma.workflowState.count.mockResolvedValue(0);

      try {
        await workflowStateResolvers.Mutation.workflowStateArchive(
          null,
          { id: completedState.id },
          ctx as never,
        );
        expect.unreachable('Should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        expect((e as GraphQLError).extensions?.code).toBe('BAD_USER_INPUT');
      }
    });
  });

  it.each([
    ["the team's default state", { defaultIssueStateId: DEFAULT_WORKFLOW_STATES[0].id }, 'backlog'],
    ['the triage state while triage is on', { triageEnabled: true }, 'triage'],
  ])('refuses to archive %s', async (_label, team, type) => {
    ctx.prisma.workflowState.findUnique.mockResolvedValue({ ...DEFAULT_WORKFLOW_STATES[0], type });
    ctx.prisma.team.findUnique.mockResolvedValue({ ...TEST_TEAM, ...team });

    await expect(
      workflowStateResolvers.Mutation.workflowStateArchive(
        null,
        { id: DEFAULT_WORKFLOW_STATES[0].id },
        ctx as never,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(ctx.prisma.workflowState.update).not.toHaveBeenCalled();
  });

  it('refuses to archive a state that holds issues without a target, as input', async () => {
    ctx.prisma.workflowState.findUnique.mockResolvedValue(DEFAULT_WORKFLOW_STATES[0]);
    ctx.prisma.issue.count.mockResolvedValue(1);

    await expect(
      workflowStateResolvers.Mutation.workflowStateArchive(
        null,
        { id: DEFAULT_WORKFLOW_STATES[0].id },
        ctx as never,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(ctx.prisma.workflowState.update).not.toHaveBeenCalled();
  });

  it.each([
    ['a team guest', 'member', 'guest'],
    // Roles are kept per level: a workspace guest is a full member of the team.
    ['a workspace guest who is a member of the team', 'guest', 'member'],
  ])('refuses every write to %s', async (_label, orgRole, teamRole) => {
    ctx.orgRole = orgRole as typeof ctx.orgRole;
    ctx.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: teamRole });
    ctx.prisma.workflowState.findUnique.mockResolvedValue(DEFAULT_WORKFLOW_STATES[0]);
    const { workflowStateArchive, workflowStateCreate, workflowStateUpdate } =
      workflowStateResolvers.Mutation;
    const id = DEFAULT_WORKFLOW_STATES[0].id;
    const input = { color: '#000', name: 'X', teamId: TEST_TEAM.id, type: 'backlog' as const };

    for (const call of [
      () => workflowStateArchive(null, { id }, ctx as never),
      () => workflowStateCreate(null, { input }, ctx as never),
      () => workflowStateUpdate(null, { id, input: { name: 'X' } }, ctx as never),
    ]) {
      await expect(call()).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
  });

  describe('WorkflowState field resolvers', () => {
    it('resolves team for a workflow state', async () => {
      ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);

      const result = await workflowStateResolvers.WorkflowState.team(
        DEFAULT_WORKFLOW_STATES[0] as never,
        {},
        ctx as never,
      );

      expect(result).toEqual(TEST_TEAM);
    });
  });
});
