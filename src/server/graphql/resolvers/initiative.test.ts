import { beforeEach, describe, expect, it, vi } from 'vitest';
import { testAuthGuard } from '../../../test/auth-guard-helper';
import { createMockContext, type MockGraphQLContext } from '../../../test/context-mock';
import { TEST_ORG } from '../../../test/fixtures';
import { initiativeResolvers } from './initiative';

const INITIATIVE = {
  archivedAt: null,
  id: '00000000-0000-0000-0000-000000000a00',
  name: 'Platform',
  organizationId: TEST_ORG.id,
};

describe('Mutation.initiativeUnarchive', () => {
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
    vi.spyOn(ctx.services.initiative, 'recomputeProgressCascade').mockResolvedValue({
      ancestors: [],
      self: null,
    });
  });

  it('throws UNAUTHENTICATED when not logged in', async () => {
    await testAuthGuard(
      initiativeResolvers.Mutation.initiativeUnarchive,
      { id: INITIATIVE.id },
      createMockContext({ orgId: null, userId: null }),
      'UNAUTHENTICATED',
    );
  });

  it('throws NOT_FOUND when no initiative in the org matches', async () => {
    ctx.prisma.initiative.updateMany.mockResolvedValue({ count: 0 });
    await testAuthGuard(
      initiativeResolvers.Mutation.initiativeUnarchive,
      { id: 'missing' },
      ctx,
      'NOT_FOUND',
    );
  });

  it('clears archivedAt, scoped to the org, and creates a SyncAction', async () => {
    ctx.prisma.initiative.updateMany.mockResolvedValue({ count: 1 });
    ctx.prisma.initiative.findUnique.mockResolvedValue(INITIATIVE);
    const createSyncAction = vi.spyOn(ctx.services.sync, 'createSyncAction');

    const res = await initiativeResolvers.Mutation.initiativeUnarchive(
      null,
      { id: INITIATIVE.id },
      ctx as never,
    );

    expect(ctx.prisma.initiative.updateMany).toHaveBeenCalledWith({
      data: { archivedAt: null },
      where: { id: INITIATIVE.id, organizationId: TEST_ORG.id },
    });
    expect(createSyncAction).toHaveBeenCalledWith(
      TEST_ORG.id,
      'U',
      'Initiative',
      INITIATIVE.id,
      INITIATIVE,
    );
    expect(res.lastSyncId).toBe('1');
  });
});

describe('progress rollups when the hierarchy changes', () => {
  const OLD_PARENT = '00000000-0000-0000-0000-000000000a01';
  const NEW_PARENT = '00000000-0000-0000-0000-000000000a02';
  const m = initiativeResolvers.Mutation;
  let ctx: MockGraphQLContext;
  /** `[action, id]` of every Initiative SyncAction, in order. */
  let emitted: Array<[string, string]>;

  beforeEach(() => {
    ctx = createMockContext();
    ctx.prisma.team.findMany.mockResolvedValue([]);
    ctx.prisma.teamMemberRole.findMany.mockResolvedValue([]);
    // Every recomputed initiative "moved", so each one asked for is broadcast.
    vi.spyOn(ctx.services.initiative, 'recomputeProgressCascade').mockImplementation(async id => ({
      ancestors: [],
      self: { ...INITIATIVE, id } as never,
    }));
    emitted = [];
    vi.spyOn(ctx.services.sync, 'createSyncAction').mockImplementation(
      async (_org, action, _model, id) => {
        emitted.push([action, id]);
        return { id: BigInt(emitted.length) };
      },
    );
    ctx.prisma.initiative.updateMany.mockResolvedValue({ count: 1 });
  });

  it('archiving a child refreshes its parent, and returns the last sync id', async () => {
    ctx.prisma.initiative.findUnique.mockResolvedValue({ ...INITIATIVE, parentId: OLD_PARENT });
    const res = await m.initiativeArchive(null, { id: INITIATIVE.id }, ctx as never);
    expect(emitted).toEqual([
      ['A', INITIATIVE.id],
      ['U', OLD_PARENT],
    ]);
    expect(res.lastSyncId).toBe('2');
  });

  it('restoring refreshes the initiative itself and its parent', async () => {
    ctx.prisma.initiative.findUnique.mockResolvedValue({ ...INITIATIVE, parentId: OLD_PARENT });
    await m.initiativeUnarchive(null, { id: INITIATIVE.id }, ctx as never);
    expect(emitted).toEqual([
      ['U', INITIATIVE.id],
      ['U', INITIATIVE.id],
      ['U', OLD_PARENT],
    ]);
  });

  it('creating under a parent refreshes the parent', async () => {
    vi.spyOn(ctx.services.initiative, 'create').mockResolvedValue({
      ...INITIATIVE,
      parentId: NEW_PARENT,
    } as never);
    await m.initiativeCreate(null, { input: { name: 'x', parentId: NEW_PARENT } }, ctx as never);
    expect(emitted).toEqual([
      ['I', INITIATIVE.id],
      ['U', NEW_PARENT],
    ]);
  });

  it('re-parenting refreshes both parents; an unrelated edit refreshes none', async () => {
    ctx.prisma.initiative.findFirst.mockResolvedValue({ ...INITIATIVE, parentId: OLD_PARENT });
    vi.spyOn(ctx.services.initiative, 'update').mockResolvedValue({
      ...INITIATIVE,
      parentId: NEW_PARENT,
    } as never);
    await m.initiativeUpdate(
      null,
      { id: INITIATIVE.id, input: { parentId: NEW_PARENT } },
      ctx as never,
    );
    expect(emitted).toEqual([
      ['U', INITIATIVE.id],
      ['U', OLD_PARENT],
      ['U', NEW_PARENT],
    ]);

    emitted.length = 0;
    await m.initiativeUpdate(null, { id: INITIATIVE.id, input: { name: 'y' } }, ctx as never);
    expect(emitted).toEqual([['U', INITIATIVE.id]]);
  });

  it('deleting broadcasts the re-rooted children and refreshes the parent', async () => {
    const child = { ...INITIATIVE, id: 'child', parentId: null };
    ctx.prisma.initiative.findFirst.mockResolvedValue({ ...INITIATIVE, parentId: OLD_PARENT });
    ctx.prisma.initiative.findMany
      .mockResolvedValueOnce([{ id: 'child' }])
      .mockResolvedValueOnce([child]);
    await m.initiativeDelete(null, { id: INITIATIVE.id }, ctx as never);
    expect(emitted).toEqual([
      ['D', INITIATIVE.id],
      ['U', 'child'],
      ['U', OLD_PARENT],
    ]);
  });
});

describe('limits on an initiative update', () => {
  const UPDATE_ID = '00000000-0000-0000-0000-000000000a10';
  let ctx: MockGraphQLContext;

  beforeEach(() => {
    ctx = createMockContext();
    ctx.prisma.initiative.findFirst.mockResolvedValue(INITIATIVE);
    ctx.prisma.initiative.findUnique.mockResolvedValue(INITIATIVE);
  });

  it('initiativeUpdateCreate answers BAD_USER_INPUT for a health the form does not offer', async () => {
    await testAuthGuard(
      initiativeResolvers.Mutation.initiativeUpdateCreate,
      { input: { body: 'x', bodyData: {}, health: 'excellent', initiativeId: INITIATIVE.id } },
      ctx,
      'BAD_USER_INPUT',
    );
    expect(ctx.prisma.initiativeUpdate.create).not.toHaveBeenCalled();
  });

  it('initiativeUpdateUpdate answers BAD_USER_INPUT for an over-long body', async () => {
    ctx.prisma.initiativeUpdate.findUnique.mockResolvedValue({
      id: UPDATE_ID,
      initiativeId: INITIATIVE.id,
      userId: ctx.userId,
    });
    await testAuthGuard(
      initiativeResolvers.Mutation.initiativeUpdateUpdate,
      { id: UPDATE_ID, input: { body: 'a'.repeat(100_001) } },
      ctx,
      'BAD_USER_INPUT',
    );
    expect(ctx.prisma.initiativeUpdate.update).not.toHaveBeenCalled();
  });
});

describe('workspace guests', () => {
  it('cannot run any initiative mutation', async () => {
    const guest = createMockContext({ orgRole: 'guest' });
    for (const mutation of Object.values(initiativeResolvers.Mutation)) {
      await testAuthGuard(mutation, { id: INITIATIVE.id, input: {} }, guest, 'FORBIDDEN');
    }
  });
});
