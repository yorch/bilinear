import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext } from '../../../test/context-mock';
import { TEST_ORG, TEST_TEAM } from '../../../test/fixtures';
import { IssueTemplateService } from '../../services/issue-template.service';
import { issueTemplateResolvers } from './issue-template';

const TEMPLATE = { id: 'tpl-1', isDefault: false, name: 'Bug', teamId: TEST_TEAM.id };

// `createMockContext` registers no issue-template service.
function createCtx() {
  const base = createMockContext();
  return {
    ...base,
    services: { ...base.services, issueTemplate: new IssueTemplateService(base.prisma as never) },
  };
}

describe('issueTemplateResolvers', () => {
  let ctx: ReturnType<typeof createCtx>;

  beforeEach(() => {
    ctx = createCtx();
    ctx.prisma.team.findUnique.mockResolvedValue(TEST_TEAM);
    ctx.prisma.issueTemplate.findUnique.mockResolvedValue(TEMPLATE);
    ctx.prisma.teamMembership.findUnique.mockResolvedValue({
      team: { organizationId: TEST_ORG.id },
    });
  });

  it('refuses every write to a team guest but lets them read', async () => {
    ctx.prisma.teamMemberRole.findUnique.mockResolvedValue({ role: 'guest' });
    const m = issueTemplateResolvers.Mutation;
    const { id } = TEMPLATE;
    const input = { name: 'X', teamId: TEST_TEAM.id };

    await testAuthGuard(m.issueTemplateCreate, { input }, ctx, 'FORBIDDEN');
    await testAuthGuard(m.issueTemplateUpdate, { id, input }, ctx, 'FORBIDDEN');
    await testAuthGuard(m.issueTemplateArchive, { id }, ctx, 'FORBIDDEN');
    await testAuthGuard(m.issueTemplateDelete, { id }, ctx, 'FORBIDDEN');
    await expect(
      issueTemplateResolvers.Query.issueTemplate(null, { id }, ctx as never),
    ).resolves.toEqual(TEMPLATE);
  });

  it('broadcasts the template that stopped being the default', async () => {
    const former = { ...TEMPLATE, id: 'tpl-old' };
    const next = { ...TEMPLATE, isDefault: true };
    ctx.prisma.issueTemplate.findMany.mockResolvedValue([{ id: former.id }]);
    ctx.prisma.issueTemplate.update.mockImplementation(({ where }) =>
      Promise.resolve(where.id === former.id ? former : next),
    );
    const createSyncAction = vi.spyOn(ctx.services.sync, 'createSyncAction');

    await issueTemplateResolvers.Mutation.issueTemplateUpdate(
      null,
      { id: TEMPLATE.id, input: { isDefault: true } },
      ctx as never,
    );

    expect(createSyncAction.mock.calls.map(c => c.slice(1))).toEqual([
      ['U', 'IssueTemplate', former.id, former],
      ['U', 'IssueTemplate', TEMPLATE.id, next],
    ]);
  });
});
