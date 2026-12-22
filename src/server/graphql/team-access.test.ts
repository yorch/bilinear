import { describe, expect, it, vi } from 'vitest';
import { createMockContext } from '../../test/context-mock';
import { TEST_ORG, TEST_TEAM, TEST_TEAM_MEMBERSHIP } from '../../test/fixtures';
import { commentResolvers } from './resolvers/comment';
import { customFieldResolvers } from './resolvers/custom-field';
import { cycleResolvers } from './resolvers/cycle';
import { issueTemplateResolvers } from './resolvers/issue-template';
import { labelResolvers } from './resolvers/label';
import { workflowStateResolvers } from './resolvers/workflow-state';
import { requireIssueReader, requireTeamReader, requireTeamWideReader } from './team-access';

// Stands in for the team as well, whose own columns none of this reads.
const ROW = { id: 'row', organizationId: TEST_ORG.id, teamId: TEST_TEAM.id };
const found = () => ({ findById: vi.fn().mockResolvedValue(ROW) });

/** Every mutation that changes how a team is set up. */
const CONFIG_MUTATIONS = {
  customFieldDefinitionArchive: customFieldResolvers.Mutation.customFieldDefinitionArchive,
  customFieldDefinitionCreate: customFieldResolvers.Mutation.customFieldDefinitionCreate,
  customFieldDefinitionDelete: customFieldResolvers.Mutation.customFieldDefinitionDelete,
  customFieldDefinitionUpdate: customFieldResolvers.Mutation.customFieldDefinitionUpdate,
  cycleArchive: cycleResolvers.Mutation.cycleArchive,
  cycleCreate: cycleResolvers.Mutation.cycleCreate,
  cycleDelete: cycleResolvers.Mutation.cycleDelete,
  cycleRollover: cycleResolvers.Mutation.cycleRollover,
  cycleUnarchive: cycleResolvers.Mutation.cycleUnarchive,
  cycleUpdate: cycleResolvers.Mutation.cycleUpdate,
  issueLabelArchive: labelResolvers.Mutation.issueLabelArchive,
  issueLabelCreate: labelResolvers.Mutation.issueLabelCreate,
  issueLabelUpdate: labelResolvers.Mutation.issueLabelUpdate,
  issueTemplateArchive: issueTemplateResolvers.Mutation.issueTemplateArchive,
  issueTemplateCreate: issueTemplateResolvers.Mutation.issueTemplateCreate,
  issueTemplateDelete: issueTemplateResolvers.Mutation.issueTemplateDelete,
  issueTemplateUpdate: issueTemplateResolvers.Mutation.issueTemplateUpdate,
  workflowStateArchive: workflowStateResolvers.Mutation.workflowStateArchive,
  workflowStateCreate: workflowStateResolvers.Mutation.workflowStateCreate,
  workflowStateUpdate: workflowStateResolvers.Mutation.workflowStateUpdate,
};

describe('team configuration and workspace guests', () => {
  // Roles are kept per level, so a workspace guest can be a full team member.
  it.each(Object.entries(CONFIG_MUTATIONS))('%s refuses one', async (_name, mutation) => {
    const base = createMockContext();
    const ctx = {
      ...base,
      orgRole: 'guest',
      services: {
        ...base.services,
        customField: { findDefinitionById: vi.fn().mockResolvedValue(ROW) },
        cycle: found(),
        issueTemplate: found(),
        label: found(),
        team: found(),
        workflowState: found(),
      },
    };
    base.prisma.teamMembership.findUnique.mockResolvedValue(TEST_TEAM_MEMBERSHIP);
    base.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'member' });

    await expect(
      (mutation as (p: unknown, a: unknown, c: unknown) => Promise<unknown>)(
        null,
        { cycleId: ROW.id, id: ROW.id, input: { name: 'X', teamId: TEST_TEAM.id } },
        ctx,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('reading a public team from outside it', () => {
  const issue = { assigneeId: null, creatorId: 'someone', id: 'i1', teamId: TEST_TEAM.id };

  function outsider(orgRole: string, team: object = {}) {
    const ctx = createMockContext({ orgRole });
    ctx.prisma.teamMembership.findUnique.mockResolvedValue(null);
    ctx.prisma.teamMemberRole.findUnique.mockResolvedValue(null);
    ctx.prisma.team.findUnique.mockResolvedValue({ ...TEST_TEAM, ...team });
    const row = { ...TEST_TEAM, memberships: [], private: false, ...team };
    // Serves both the loader and the visibility query, which asks for private teams.
    ctx.prisma.team.findMany.mockImplementation(
      async ({ where }: { where: { private?: boolean } }) =>
        where.private && !row.private ? [] : [row],
    );
    ctx.prisma.teamMembership.findMany.mockResolvedValue([]);
    ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
    return ctx as never as Parameters<typeof requireIssueReader>[0];
  }

  it('is open to a workspace member', async () => {
    await expect(requireIssueReader(outsider('member'), issue as never)).resolves.toBeUndefined();
    await expect(requireTeamReader(outsider('member'), TEST_TEAM.id)).resolves.toBeUndefined();
    await expect(requireTeamWideReader(outsider('member'), TEST_TEAM.id)).resolves.toBeUndefined();
  });

  it.each([
    ['a workspace guest', 'guest', {}],
    ['a private team', 'member', { private: true }],
    ['a team of another workspace', 'member', { organizationId: 'other' }],
  ])('is closed for %s', async (_name, role, team) => {
    await expect(requireIssueReader(outsider(role, team), issue as never)).rejects.toThrow();
    await expect(requireTeamReader(outsider(role, team), TEST_TEAM.id)).rejects.toThrow();
    await expect(requireTeamWideReader(outsider(role, team), TEST_TEAM.id)).rejects.toThrow();
  });

  it('gives no write', async () => {
    const ctx = outsider('member') as never as ReturnType<typeof createMockContext>;
    ctx.prisma.issue.findUnique.mockResolvedValue({ ...issue, organizationId: TEST_ORG.id });
    await expect(
      commentResolvers.Mutation.commentCreate(
        null,
        { input: { body: 'x', issueId: 'i1' } } as never,
        ctx as never,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});
