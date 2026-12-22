import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockContext, type MockGraphQLContext } from '@/test/context-mock';
import { TEST_ORG } from '@/test/fixtures';
import { automationResolvers } from './automation';
import { organizationResolvers } from './organization';

describe('administration audit trail', () => {
  let ctx: MockGraphQLContext;
  let log: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    ctx = createMockContext();
    ctx.orgRole = 'owner';
    log = vi.fn().mockResolvedValue(undefined);
    ctx.services.auditLog.log = log as never;
  });

  const actions = () => log.mock.calls.map(c => c[0].action);

  it('records automation create, toggle, edit and delete', async () => {
    const rule = { enabled: false, id: 'r1', name: 'Rule' } as never;
    vi.spyOn(ctx.services.automation, 'create').mockResolvedValue(rule);
    vi.spyOn(ctx.services.automation, 'update').mockResolvedValue(rule);
    vi.spyOn(ctx.services.automation, 'archive').mockResolvedValue(rule);
    const { Mutation } = automationResolvers;

    await Mutation.automationRuleCreate(null, { input: {} as never }, ctx as never);
    await Mutation.automationRuleUpdate(
      null,
      { id: 'r1', input: { enabled: false } },
      ctx as never,
    );
    await Mutation.automationRuleUpdate(null, { id: 'r1', input: { name: 'x' } }, ctx as never);
    await Mutation.automationRuleArchive(null, { id: 'r1' }, ctx as never);

    expect(actions()).toEqual([
      'automation.created',
      'automation.disabled',
      'automation.updated',
      'automation.deleted',
    ]);
  });

  it('keeps automation rules from members', async () => {
    ctx.orgRole = 'member';
    await expect(
      automationResolvers.Query.automationRules(null, {}, ctx as never),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  it('records a rename and drops the replaced logo', async () => {
    const before = { ...TEST_ORG, logoUrl: 'https://app/api/uploads/logo-old.png' };
    ctx.prisma.organization.findUnique.mockResolvedValue(before);
    vi.spyOn(ctx.services.organization, 'update').mockResolvedValue({
      ...before,
      logoUrl: null,
      name: 'Renamed',
    } as never);
    const discard = vi.spyOn(ctx.services.file, 'discardLogo').mockResolvedValue();

    await organizationResolvers.Mutation.organizationUpdate(
      null,
      { input: { logoUrl: null, name: 'Renamed' } },
      ctx as never,
    );

    expect(actions()).toEqual(['organization.updated']);
    expect(log.mock.calls[0][0].metadata).toEqual({
      logoUrl: { from: before.logoUrl, to: null },
      name: { from: before.name, to: 'Renamed' },
    });
    expect(discard).toHaveBeenCalledWith(before.logoUrl);
  });

  it("refuses an uploaded file that is not the caller's logo", async () => {
    ctx.prisma.organization.findUnique.mockResolvedValue(TEST_ORG);
    ctx.prisma.file.findFirst.mockResolvedValue(null);
    const update = vi.spyOn(ctx.services.organization, 'update');

    await expect(
      organizationResolvers.Mutation.organizationUpdate(
        null,
        { input: { logoUrl: 'https://app/api/uploads/logo-theirs.png' } },
        ctx as never,
      ),
    ).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    expect(update).not.toHaveBeenCalled();
  });
});
