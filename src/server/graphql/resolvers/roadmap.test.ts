import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext } from '../../../test/context-mock';
import { TEST_ORG } from '../../../test/fixtures';
import { ProjectService } from '../../services/project.service';
import { RoadmapService } from '../../services/roadmap.service';
import { roadmapResolvers } from './roadmap';

const PROJECT = { id: 'p1', organizationId: TEST_ORG.id };
const ROADMAP = {
  enabled: true,
  id: 'r1',
  organization: { archivedAt: null, suspendedAt: null },
  organizationId: TEST_ORG.id,
  passwordHash: null,
  slug: 'acme',
};

function makeCtx(orgRole: string | null = 'owner') {
  const base = createMockContext({ orgRole });
  base.prisma.team.findMany.mockResolvedValue([]);
  base.prisma.teamMemberRole.findMany.mockResolvedValue([]);
  return {
    ...base,
    services: {
      ...base.services,
      project: new ProjectService(base.prisma as never),
      roadmap: new RoadmapService(base.prisma as never),
    },
  };
}

describe('publishing a project to the public roadmap', () => {
  const toggle = roadmapResolvers.Mutation.projectSetRoadmapVisible;

  it('is refused for members and guests', async () => {
    for (const role of ['member', 'guest']) {
      const ctx = makeCtx(role);
      ctx.prisma.project.findUnique.mockResolvedValue(PROJECT);
      await testAuthGuard(toggle, { id: 'p1', visible: true }, ctx, 'FORBIDDEN');
      expect(ctx.prisma.project.update).not.toHaveBeenCalled();
    }
  });

  it('works for an admin and emits a SyncAction', async () => {
    const ctx = makeCtx('admin');
    ctx.prisma.project.findUnique.mockResolvedValue(PROJECT);
    ctx.prisma.project.update.mockResolvedValue({ ...PROJECT, roadmapVisible: true });
    const emit = vi.spyOn(ctx.services.sync, 'createSyncAction');
    await toggle(null, { id: 'p1', visible: true }, ctx as never);
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('audits publishing a project to the anonymous page', async () => {
    const ctx = makeCtx('admin');
    ctx.prisma.project.findUnique.mockResolvedValue(PROJECT);
    ctx.prisma.project.update.mockResolvedValue({ ...PROJECT, roadmapVisible: true });
    const log = vi.spyOn(ctx.services.auditLog, 'log').mockResolvedValue();
    await toggle(null, { id: 'p1', visible: true }, ctx as never);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'project.roadmap_visibility_changed',
        metadata: { visible: true },
        resourceId: 'p1',
        resourceType: 'Project',
      }),
    );
  });

  it('is NOT_FOUND to an admin for a project behind a private team they are outside of', async () => {
    const ctx = makeCtx('admin');
    ctx.prisma.team.findMany.mockResolvedValue([
      { id: 'secret', memberships: [], organizationId: TEST_ORG.id },
    ]);
    ctx.prisma.project.findMany.mockResolvedValue([
      {
        id: 'p1',
        leadId: null,
        members: [],
        organizationId: TEST_ORG.id,
        teams: [{ teamId: 'secret' }],
      },
    ]);
    ctx.prisma.project.findUnique.mockResolvedValue(PROJECT);
    await testAuthGuard(toggle, { id: 'p1', visible: true }, ctx, 'NOT_FOUND');
    expect(ctx.prisma.project.update).not.toHaveBeenCalled();
  });
});

describe('publicRoadmapUpsert', () => {
  const upsert = roadmapResolvers.Mutation.publicRoadmapUpsert;

  it('is refused for a member', async () => {
    await testAuthGuard(upsert, { input: { enabled: true } }, makeCtx('member'), 'FORBIDDEN');
  });

  it('maps an over-long password to BAD_USER_INPUT', async () => {
    await testAuthGuard(
      upsert,
      { input: { password: 'x'.repeat(300) } },
      makeCtx(),
      'BAD_USER_INPUT',
    );
  });
});

describe('publicRoadmapPage', () => {
  let ctx: ReturnType<typeof makeCtx>;
  const page = roadmapResolvers.Query.publicRoadmapPage;

  beforeEach(() => {
    ctx = makeCtx();
    ctx.prisma.project.findMany.mockResolvedValue([]);
  });

  it('serves a live workspace', async () => {
    ctx.prisma.publicRoadmap.findUnique.mockResolvedValue(ROADMAP);
    const res = await page(null, { slug: 'acme' }, ctx as never);
    expect(res.requiresPassword).toBe(false);
  });

  it('is NOT_FOUND once the workspace is suspended or archived', async () => {
    for (const field of ['suspendedAt', 'archivedAt']) {
      ctx.prisma.publicRoadmap.findUnique.mockResolvedValue({
        ...ROADMAP,
        organization: { ...ROADMAP.organization, [field]: new Date() },
      });
      await testAuthGuard(page, { slug: 'acme' }, ctx, 'NOT_FOUND');
    }
  });
});
