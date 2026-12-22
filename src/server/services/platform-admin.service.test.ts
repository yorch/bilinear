import { beforeEach, describe, expect, it } from 'vitest';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  decodeCreatedAtCursor,
  encodeCreatedAtCursor,
  ImpersonationTargetError,
  InvalidCursorError,
  LastPlatformAdminError,
  PlatformAdminService,
  SelfTargetError,
  TenantNotFoundError,
  TenantNotLockedError,
} from './platform-admin.service';

const NOW = new Date('2026-01-02T03:04:05Z');
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ID = '33333333-3333-4333-8333-333333333333';

describe('PlatformAdminService', () => {
  let prisma: MockPrismaClient;
  let service: PlatformAdminService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new PlatformAdminService(prisma as never);
  });

  describe('setPlatformAdmin', () => {
    it('refuses to revoke the last remaining platform admin', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: USER_ID }) // assertUserExists
        .mockResolvedValueOnce({ isPlatformAdmin: true }); // target lookup
      prisma.user.count.mockResolvedValue(1);

      await expect(service.setPlatformAdmin(USER_ID, false)).rejects.toBeInstanceOf(
        LastPlatformAdminError,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('revokes admin when another admin remains', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: USER_ID })
        .mockResolvedValueOnce({ isPlatformAdmin: true });
      prisma.user.count.mockResolvedValue(2);
      prisma.user.update.mockResolvedValue({ id: USER_ID, isPlatformAdmin: false });

      await service.setPlatformAdmin(USER_ID, false);
      expect(prisma.user.update).toHaveBeenCalledWith({
        data: { isPlatformAdmin: false },
        where: { id: USER_ID },
      });
    });

    it('grants admin without the last-admin check', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ id: USER_ID });
      prisma.user.update.mockResolvedValue({ id: USER_ID, isPlatformAdmin: true });

      await service.setPlatformAdmin(USER_ID, true);
      expect(prisma.user.count).not.toHaveBeenCalled();
      expect(prisma.user.update).toHaveBeenCalled();
    });
  });

  describe('self-targeting guard', () => {
    it('refuses to suspend yourself, comparing by user id', async () => {
      prisma.user.count.mockResolvedValue(5);
      await expect(service.setUserActive(USER_ID, false, USER_ID)).rejects.toBeInstanceOf(
        SelfTargetError,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('refuses to revoke your own admin flag', async () => {
      prisma.user.count.mockResolvedValue(5);
      await expect(service.setPlatformAdmin(USER_ID, false, USER_ID)).rejects.toBeInstanceOf(
        SelfTargetError,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('still lets an admin suspend someone else', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: OTHER_ID })
        .mockResolvedValueOnce({ isPlatformAdmin: false });
      prisma.user.update.mockResolvedValue({ active: false, id: OTHER_ID });
      await service.setUserActive(OTHER_ID, false, USER_ID);
      expect(prisma.user.update).toHaveBeenCalled();
    });
  });

  describe('setUserActive', () => {
    it('refuses to suspend the last active platform admin', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: USER_ID }) // assertUserExists
        .mockResolvedValueOnce({ isPlatformAdmin: true }); // target lookup
      prisma.user.count.mockResolvedValue(1); // active admins

      await expect(service.setUserActive(USER_ID, false)).rejects.toBeInstanceOf(
        LastPlatformAdminError,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('suspends an admin when another active admin remains', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: USER_ID })
        .mockResolvedValueOnce({ isPlatformAdmin: true });
      prisma.user.count.mockResolvedValue(2);
      prisma.user.update.mockResolvedValue({ active: false, id: USER_ID });

      await service.setUserActive(USER_ID, false);
      expect(prisma.user.update).toHaveBeenCalledWith({
        data: { active: false },
        where: { id: USER_ID },
      });
    });

    it('suspends a non-admin without the last-admin check', async () => {
      prisma.user.findUnique
        .mockResolvedValueOnce({ id: USER_ID })
        .mockResolvedValueOnce({ isPlatformAdmin: false });
      prisma.user.update.mockResolvedValue({ active: false, id: USER_ID });

      await service.setUserActive(USER_ID, false);
      expect(prisma.user.count).not.toHaveBeenCalled();
      expect(prisma.user.update).toHaveBeenCalled();
    });

    it('reactivating skips the guard entirely', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({ id: USER_ID });
      prisma.user.update.mockResolvedValue({ active: true, id: USER_ID });

      await service.setUserActive(USER_ID, true);
      expect(prisma.user.count).not.toHaveBeenCalled();
      expect(prisma.user.update).toHaveBeenCalled();
    });
  });

  describe('resolveImpersonationTarget', () => {
    it('throws when the user does not exist', async () => {
      prisma.user.findUnique.mockResolvedValue(null);
      await expect(service.resolveImpersonationTarget('missing')).rejects.toBeInstanceOf(
        ImpersonationTargetError,
      );
    });

    it('throws when the user is suspended', async () => {
      prisma.user.findUnique.mockResolvedValue({ active: false, id: USER_ID });
      await expect(service.resolveImpersonationTarget(USER_ID)).rejects.toThrow(/suspended user/i);
    });

    it('throws when the user is not a member of the target org', async () => {
      prisma.user.findUnique.mockResolvedValue({ active: true, id: USER_ID });
      prisma.organizationMember.findFirst.mockResolvedValue(null);
      await expect(service.resolveImpersonationTarget(USER_ID, ORG_ID)).rejects.toThrow(
        /not a member/i,
      );
    });

    it('throws when the target org is suspended', async () => {
      prisma.user.findUnique.mockResolvedValue({ active: true, id: USER_ID });
      prisma.organizationMember.findFirst.mockResolvedValue({
        organization: { archivedAt: null, id: ORG_ID, suspendedAt: new Date() },
      });
      await expect(service.resolveImpersonationTarget(USER_ID, ORG_ID)).rejects.toThrow(
        /suspended/i,
      );
    });

    it('returns the resolved user and org when valid', async () => {
      const user = { active: true, id: USER_ID };
      const org = { archivedAt: null, id: ORG_ID, suspendedAt: null };
      prisma.user.findUnique.mockResolvedValue(user);
      prisma.organizationMember.findFirst.mockResolvedValue({ organization: org });

      const result = await service.resolveImpersonationTarget(USER_ID, ORG_ID);
      expect(result).toEqual({ org, user });
    });
  });

  describe('suspendTenant', () => {
    it('throws when the tenant does not exist', async () => {
      prisma.organization.findUnique.mockResolvedValue(null);
      await expect(service.suspendTenant(ORG_ID, 'spam')).rejects.toBeInstanceOf(
        TenantNotFoundError,
      );
    });

    it('stamps suspendedAt and reason', async () => {
      prisma.organization.findUnique.mockResolvedValue({ id: ORG_ID });
      prisma.organization.update.mockResolvedValue({ id: ORG_ID, suspendedAt: new Date() });

      await service.suspendTenant(ORG_ID, '  abuse  ');
      const arg = prisma.organization.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: ORG_ID });
      expect(arg.data.suspendedReason).toBe('abuse');
      expect(arg.data.suspendedAt).toBeInstanceOf(Date);
    });
  });

  describe('restoreTenant', () => {
    it.each([
      ['un-archives, keeping an earlier suspension', NOW, NOW, 'archived', { archivedAt: null }],
      ['un-archives', NOW, null, 'archived', { archivedAt: null }],
      ['lifts a suspension', null, NOW, 'suspended', { suspendedAt: null, suspendedReason: null }],
    ])('%s', async (_name, archivedAt, suspendedAt, from, data) => {
      prisma.organization.findUnique.mockResolvedValue({ archivedAt, suspendedAt });
      expect(await service.restoreTenant(ORG_ID)).toEqual({ from });
      expect(prisma.organization.update).toHaveBeenCalledWith({ data, where: { id: ORG_ID } });
    });

    it('refuses when there is nothing to restore', async () => {
      prisma.organization.findUnique.mockResolvedValue({ archivedAt: null, suspendedAt: null });
      await expect(service.restoreTenant(ORG_ID)).rejects.toBeInstanceOf(TenantNotLockedError);
      expect(prisma.organization.update).not.toHaveBeenCalled();
    });
  });

  it('treats an id that is not a UUID as not found, before any query', async () => {
    expect(await service.getTenant('nope')).toBeNull();
    expect(await service.getUser('nope')).toBeNull();
    await expect(service.suspendTenant('nope', null)).rejects.toBeInstanceOf(TenantNotFoundError);
    expect(prisma.organization.findUnique).not.toHaveBeenCalled();
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('counts an organization that is suspended and archived once', async () => {
    const orgs = [
      { archivedAt: null, suspendedAt: null },
      { archivedAt: null, suspendedAt: NOW },
      { archivedAt: NOW, suspendedAt: NOW },
      { archivedAt: NOW, suspendedAt: null },
    ];
    prisma.organization.count.mockImplementation(
      async (args?: { where?: object }) =>
        orgs.filter(org =>
          Object.entries(args?.where ?? {}).every(([field, want]) => {
            const value = org[field as keyof typeof org];
            return field === 'createdAt' || (want === null ? value === null : value !== null);
          }),
        ).length,
    );
    prisma.organization.findMany.mockResolvedValue([]);
    const m = await service.getMetrics();
    expect([m.totalOrgs, m.activeOrgs, m.suspendedOrgs, m.archivedOrgs]).toEqual([4, 1, 1, 2]);
  });

  it('names the workspaces and people the audit log refers to', async () => {
    const at = { actor: null, createdAt: NOW };
    prisma.platformAuditLog.findMany.mockResolvedValue([
      { ...at, id: 'a', targetId: ORG_ID, targetType: 'Organization' },
      { ...at, id: 'b', targetId: USER_ID, targetType: 'User' },
      { ...at, id: 'c', targetId: null, targetType: 'Setting' },
    ]);
    prisma.organization.findMany.mockResolvedValue([{ id: ORG_ID, name: 'Acme' }]);
    prisma.user.findMany.mockResolvedValue([{ displayName: 'Ada', email: 'a@x.io', id: USER_ID }]);
    const { entries } = await service.listAuditLog({});
    expect(entries.map(e => e.targetName)).toEqual(['Acme', 'Ada', null]);
  });

  describe('cursor pagination', () => {
    const mkUser = (n: number) => ({
      active: true,
      createdAt: new Date(Date.UTC(2026, 0, 100 - n)),
      displayName: `U${n}`,
      email: `u${n}@x.test`,
      id: `00000000-0000-0000-0000-00000000000${n}`,
      isPlatformAdmin: false,
      lastSeen: null,
      orgMemberships: [],
    });

    it('listUsersPage returns the page, total and a cursor when more rows remain', async () => {
      // limit 2 -> service asks for 3 rows to detect a further page
      prisma.user.findMany.mockResolvedValue([mkUser(1), mkUser(2), mkUser(3)]);
      prisma.user.count.mockResolvedValue(7);

      const page = await service.listUsersPage({ limit: 2 });

      expect(page.items.map(u => u.displayName)).toEqual(['U1', 'U2']);
      expect(page.total).toBe(7);
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBe(encodeCreatedAtCursor(mkUser(2)));
      expect(prisma.user.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3 }));
    });

    it('listUsersPage reports no further page on the last slice', async () => {
      prisma.user.findMany.mockResolvedValue([mkUser(1)]);
      prisma.user.count.mockResolvedValue(1);

      const page = await service.listUsersPage({ limit: 2 });

      expect(page.hasMore).toBe(false);
      expect(page.nextCursor).toBeNull();
    });

    it('listUsersPage continues strictly after the cursor row (keyset on createdAt, id)', async () => {
      prisma.user.findMany.mockResolvedValue([]);
      prisma.user.count.mockResolvedValue(0);
      const cursor = encodeCreatedAtCursor(mkUser(2));

      await service.listUsersPage({ cursor, query: 'bob' });

      const args = prisma.user.findMany.mock.calls[0]?.[0] as {
        where: { AND: Array<Record<string, unknown>> };
      };
      expect(args.where.AND[1]).toEqual({
        OR: [
          { createdAt: { lt: mkUser(2).createdAt } },
          { createdAt: mkUser(2).createdAt, id: { lt: mkUser(2).id } },
        ],
      });
      // total counts the filter only, never the cursor
      expect(prisma.user.count).toHaveBeenCalledWith({
        where: expect.not.objectContaining({ AND: expect.anything() }),
      });
    });

    it('listTenantsPage paginates the same way and honours includeArchived', async () => {
      const org = (n: number) => ({
        _count: { issues: 0, members: 1 },
        archivedAt: null,
        createdAt: new Date(Date.UTC(2026, 0, 100 - n)),
        id: `o${n}`,
        name: `Org ${n}`,
        suspendedAt: null,
        suspendedReason: null,
        urlKey: `org-${n}`,
      });
      prisma.organization.findMany.mockResolvedValue([org(1), org(2), org(3)]);
      prisma.organization.count.mockResolvedValue(9);

      const page = await service.listTenantsPage({ limit: 2 });

      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(9);
      expect(page.nextCursor).toBe(encodeCreatedAtCursor(org(2)));
      expect(prisma.organization.count).toHaveBeenCalledWith({ where: { archivedAt: null } });
    });

    it('decodeCreatedAtCursor rejects malformed cursors with a typed error (never reaches Postgres)', () => {
      const ID = '00000000-0000-0000-0000-000000000001';
      for (const bad of [
        'garbage',
        `not-a-date|${ID}`,
        '2026-01-01T00:00:00Z|notauuid',
        '2026-01-01T00:00:00.000Z|',
        `|${ID}`,
        `2026-13-45T00:00:00.000Z|${ID}`,
      ]) {
        expect(() => decodeCreatedAtCursor(bad), bad).toThrow(InvalidCursorError);
      }
      expect(decodeCreatedAtCursor(null)).toBeNull();
      expect(decodeCreatedAtCursor('')).toBeNull();
      expect(decodeCreatedAtCursor(`2026-01-01T00:00:00.000Z|${ID}`)).toEqual({
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        id: ID,
      });
    });

    it('list pages reject a bad cursor before querying', async () => {
      const cursor = '2026-01-01T00:00:00Z|notauuid';
      await expect(service.listUsersPage({ cursor })).rejects.toBeInstanceOf(InvalidCursorError);
      await expect(service.listTenantsPage({ cursor })).rejects.toBeInstanceOf(InvalidCursorError);
      expect(prisma.user.findMany).not.toHaveBeenCalled();
      expect(prisma.organization.findMany).not.toHaveBeenCalled();
    });
  });
});
