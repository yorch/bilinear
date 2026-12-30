import { beforeEach, describe, expect, it } from 'vitest';
import { type OrganizationRole, Prisma } from '../../generated/prisma';
import { TEST_ORG, TEST_USER } from '../../test/fixtures';
import { createMockPrisma, type MockPrismaClient } from '../../test/prisma-mock';
import {
  CannotRemoveSelfError,
  InvalidLogoUrlError,
  InvalidOrganizationNameError,
  InvalidRoleError,
  InvalidUrlKeyError,
  LastOwnerError,
  MemberNotFoundError,
  OrganizationService,
  OwnerRoleRequiredError,
  UrlKeyTakenError,
} from './organization.service';

describe('OrganizationService.createWithOwner', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
  });

  it('creates the org and founding owner membership in one transaction', async () => {
    prisma.organization.create.mockResolvedValue(TEST_ORG);
    prisma.organizationMember.create.mockResolvedValue({});

    const org = await svc.createWithOwner(TEST_USER.id, {
      name: 'Acme',
      urlKey: 'acme',
    });

    expect(org).toEqual(TEST_ORG);
    expect(prisma.$transaction).toHaveBeenCalledOnce();
    // Both writes happen via the tx client passed into the callback.
    expect(prisma.organization.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { name: 'Acme', urlKey: 'acme' },
      }),
    );
    expect(prisma.organizationMember.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ role: 'owner', userId: TEST_USER.id }),
      }),
    );
  });

  it('rejects URL keys that violate the slug shape before touching the DB', async () => {
    await expect(
      svc.createWithOwner(TEST_USER.id, { name: 'Acme', urlKey: 'NoCaps' }),
    ).rejects.toBeInstanceOf(InvalidUrlKeyError);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['   ', 'x'.repeat(256)])('rejects the unusable name "%s"', async name => {
    await expect(
      svc.createWithOwner(TEST_USER.id, { name, urlKey: 'acme' }),
    ).rejects.toBeInstanceOf(InvalidOrganizationNameError);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each(['admin', 'login', 'roadmap', 'api'])(
    'rejects the reserved route key "%s" as taken without touching the DB',
    async key => {
      await expect(
        svc.createWithOwner(TEST_USER.id, { name: 'Acme', urlKey: key }),
      ).rejects.toBeInstanceOf(UrlKeyTakenError);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it('rejects a reserved key on rename too', async () => {
    await expect(svc.update(TEST_ORG.id, { urlKey: 'admin' })).rejects.toBeInstanceOf(
      UrlKeyTakenError,
    );
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('translates Prisma P2002 unique-constraint into UrlKeyTakenError', async () => {
    const p2002 = Object.assign(Object.create(Prisma.PrismaClientKnownRequestError.prototype), {
      code: 'P2002',
      message: 'Unique constraint failed',
    }) as Prisma.PrismaClientKnownRequestError;

    prisma.$transaction.mockRejectedValue(p2002);

    await expect(
      svc.createWithOwner(TEST_USER.id, { name: 'Acme', urlKey: 'acme' }),
    ).rejects.toBeInstanceOf(UrlKeyTakenError);
  });

  it('recognises a P2002 from another copy of the Prisma runtime (not an instance of our class)', async () => {
    // Bundlers can load the runtime into several chunks; the error class then
    // differs from the one this module imports, so `instanceof` is false.
    prisma.$transaction.mockRejectedValue(
      Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }),
    );

    await expect(
      svc.createWithOwner(TEST_USER.id, { name: 'Acme', urlKey: 'acme' }),
    ).rejects.toBeInstanceOf(UrlKeyTakenError);
  });

  it('lets non-P2002 Prisma errors bubble up unchanged', async () => {
    const other = new Error('connection lost');
    prisma.$transaction.mockRejectedValue(other);

    await expect(svc.createWithOwner(TEST_USER.id, { name: 'Acme', urlKey: 'acme' })).rejects.toBe(
      other,
    );
  });
});

describe('OrganizationService.updateMemberRole', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
  });

  it('updates the role and returns the new membership row', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({
      id: 'm1',
      organizationId: TEST_ORG.id,
      role: 'member',
      userId: TEST_USER.id,
    });
    prisma.organizationMember.update.mockResolvedValue({
      id: 'm1',
      organizationId: TEST_ORG.id,
      role: 'admin',
      userId: TEST_USER.id,
    });

    const result = await svc.updateMemberRole(TEST_ORG.id, TEST_USER.id, 'admin', 'owner');

    expect(result.role).toBe('admin');
  });

  it('rejects roles outside the documented set', async () => {
    await expect(
      svc.updateMemberRole(TEST_ORG.id, TEST_USER.id, 'superuser' as OrganizationRole, 'owner'),
    ).rejects.toBeInstanceOf(InvalidRoleError);

    expect(prisma.organizationMember.findUnique).not.toHaveBeenCalled();
  });

  it('throws MemberNotFoundError when the user is not in the org', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue(null);

    await expect(
      svc.updateMemberRole(TEST_ORG.id, 'unknown-user', 'admin', 'owner'),
    ).rejects.toBeInstanceOf(MemberNotFoundError);

    expect(prisma.organizationMember.update).not.toHaveBeenCalled();
  });
});

describe('OrganizationService — small finders', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
  });

  it('isMember returns true when the membership row exists', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ id: 'm1' });
    await expect(svc.isMember(TEST_ORG.id, TEST_USER.id)).resolves.toBe(true);
  });

  it('isMember returns false when the membership row is missing', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue(null);
    await expect(svc.isMember(TEST_ORG.id, TEST_USER.id)).resolves.toBe(false);
  });

  it('getMemberRole returns the role string for a member', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ role: 'admin' });
    await expect(svc.getMemberRole(TEST_ORG.id, TEST_USER.id)).resolves.toBe('admin');
  });

  it('getMemberRole returns null for a non-member', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue(null);
    await expect(svc.getMemberRole(TEST_ORG.id, 'nobody')).resolves.toBeNull();
  });
});

describe('OrganizationService owner guards', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;
  const OTHER_USER = 'user-2';

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
    prisma.organizationMember.update.mockResolvedValue({ role: 'admin' });
  });

  it('refuses to let an admin grant ownership', async () => {
    // Privilege escalation: requireOrgRole(['owner','admin']) alone let an
    // admin promote a second account of theirs to owner.
    prisma.organizationMember.findUnique.mockResolvedValue({ role: 'member' });

    await expect(
      svc.updateMemberRole(TEST_ORG.id, OTHER_USER, 'owner', 'admin'),
    ).rejects.toBeInstanceOf(OwnerRoleRequiredError);
    expect(prisma.organizationMember.update).not.toHaveBeenCalled();
  });

  it('refuses to let an admin demote an owner', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ role: 'owner' });

    await expect(
      svc.updateMemberRole(TEST_ORG.id, OTHER_USER, 'member', 'admin'),
    ).rejects.toBeInstanceOf(OwnerRoleRequiredError);
  });

  it('lets an owner grant ownership', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ role: 'member' });
    prisma.organizationMember.update.mockResolvedValue({ role: 'owner' });

    await expect(svc.updateMemberRole(TEST_ORG.id, OTHER_USER, 'owner', 'owner')).resolves.toEqual({
      role: 'owner',
    });
  });

  it('refuses to demote the last owner', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ role: 'owner' });
    prisma.organizationMember.count.mockResolvedValue(0); // no other owners

    await expect(
      svc.updateMemberRole(TEST_ORG.id, OTHER_USER, 'admin', 'owner'),
    ).rejects.toBeInstanceOf(LastOwnerError);
  });
});

describe('OrganizationService last-owner guard is serialised per org', () => {
  it.each([
    [
      'updateMemberRole',
      (s: OrganizationService) => s.updateMemberRole(TEST_ORG.id, 'u2', 'member', 'owner'),
    ],
    ['removeMember', (s: OrganizationService) => s.removeMember(TEST_ORG.id, 'u2', null)],
    ['leaveOrganization', (s: OrganizationService) => s.leaveOrganization(TEST_ORG.id, 'u2')],
  ])('%s locks, then counts, then writes, in one transaction', async (_name, run) => {
    const prisma = createMockPrisma();
    const order: string[] = [];
    const tx = createMockPrisma();
    tx.$queryRaw.mockImplementation(async (sql: TemplateStringsArray, key: string) => {
      order.push(`${sql.join('?').includes('pg_advisory_xact_lock') ? 'lock' : 'query'} ${key}`);
    });
    tx.organizationMember.findUnique.mockResolvedValue({ role: 'owner', userId: 'u2' });
    tx.organizationMember.count.mockImplementation(async () => {
      order.push('count');
      return 1;
    });
    tx.organizationMember.update.mockImplementation(async () => order.push('write'));
    tx.organizationMember.delete.mockImplementation(async () => order.push('write'));
    prisma.$transaction.mockImplementation(async (fn: (client: unknown) => unknown) => fn(tx));

    await run(new OrganizationService(prisma as never));

    expect(order).toEqual([`lock org-owners:${TEST_ORG.id}`, 'count', 'write']);
    expect(prisma.organizationMember.count).not.toHaveBeenCalled();
  });
});

describe('OrganizationService.removeMember', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;
  const ACTOR = { role: 'admin', userId: TEST_USER.id };
  const TARGET = 'user-2';

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
    prisma.organizationMember.findUnique.mockResolvedValue({ id: 'm2', role: 'member' });
    prisma.teamMembership.deleteMany.mockResolvedValue({ count: 3 });
    prisma.organizationMember.delete.mockResolvedValue({ id: 'm2', role: 'member' });
  });

  it('drops the org membership and every team membership inside it', async () => {
    const removed = await svc.removeMember(TEST_ORG.id, TARGET, ACTOR);

    expect(removed).toEqual({ id: 'm2', role: 'member' });
    expect(prisma.teamMembership.deleteMany).toHaveBeenCalledWith({
      where: { team: { organizationId: TEST_ORG.id }, userId: TARGET },
    });
    expect(prisma.organizationMember.delete).toHaveBeenCalled();
  });

  it("deletes the member's pending reminders in that workspace in the same transaction", async () => {
    prisma.issueReminder.deleteMany.mockResolvedValue({ count: 2 });
    await svc.removeMember(TEST_ORG.id, TARGET, ACTOR);
    expect(prisma.issueReminder.deleteMany).toHaveBeenCalledWith({
      where: { organizationId: TEST_ORG.id, userId: TARGET },
    });
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it("drops the member's issue subscriptions in that workspace only", async () => {
    await svc.removeMember(TEST_ORG.id, TARGET, ACTOR);
    expect(prisma.notificationSubscription.deleteMany).toHaveBeenCalledWith({
      where: { issue: { organizationId: TEST_ORG.id }, userId: TARGET },
    });
  });

  it('never touches the global user.active flag', async () => {
    // Removing someone from one workspace must not sign them out of their
    // others — that is what SCIM's org-scoped deprovisioning gets right too.
    await svc.removeMember(TEST_ORG.id, TARGET, ACTOR);

    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses self-removal', async () => {
    await expect(svc.removeMember(TEST_ORG.id, TEST_USER.id, ACTOR)).rejects.toBeInstanceOf(
      CannotRemoveSelfError,
    );
    expect(prisma.organizationMember.delete).not.toHaveBeenCalled();
  });

  it('reports a target who is not a member', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue(null);

    await expect(svc.removeMember(TEST_ORG.id, TARGET, ACTOR)).rejects.toBeInstanceOf(
      MemberNotFoundError,
    );
  });

  it('refuses to let an admin remove an owner', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ id: 'm2', role: 'owner' });

    await expect(svc.removeMember(TEST_ORG.id, TARGET, ACTOR)).rejects.toBeInstanceOf(
      OwnerRoleRequiredError,
    );
  });

  it('refuses to remove the last owner even for an owner', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue({ id: 'm2', role: 'owner' });
    prisma.organizationMember.count.mockResolvedValue(0);

    await expect(
      svc.removeMember(TEST_ORG.id, TARGET, { role: 'owner', userId: TEST_USER.id }),
    ).rejects.toBeInstanceOf(LastOwnerError);
  });
});

/**
 * `organizationUpdate` is the first writer `logo_url` has ever had, and the
 * whole organization row is broadcast as a SyncAction payload — so an
 * unvalidated value lands in every member's IndexedDB and every subsequent
 * bootstrap. `name` is `VarChar(255)`, and reaching Prisma with a longer one
 * surfaced as INTERNAL_SERVER_ERROR rather than as bad input.
 */
describe('OrganizationService.update — input validation', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    prisma.organization.update.mockResolvedValue(TEST_ORG);
    svc = new OrganizationService(prisma as never);
  });

  it('rejects a name longer than the column', async () => {
    await expect(svc.update(TEST_ORG.id, { name: 'x'.repeat(256) })).rejects.toBeInstanceOf(
      InvalidOrganizationNameError,
    );
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('rejects a blank name', async () => {
    await expect(svc.update(TEST_ORG.id, { name: '   ' })).rejects.toBeInstanceOf(
      InvalidOrganizationNameError,
    );
  });

  it('rejects a data: logo URL', async () => {
    // The write amplifier: megabytes of base64 fanned out to every client.
    await expect(
      svc.update(TEST_ORG.id, { logoUrl: 'data:image/png;base64,AAAA' }),
    ).rejects.toBeInstanceOf(InvalidLogoUrlError);
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('rejects a javascript: logo URL', async () => {
    await expect(
      svc.update(TEST_ORG.id, { logoUrl: 'javascript:alert(1)' }),
    ).rejects.toBeInstanceOf(InvalidLogoUrlError);
  });

  it('rejects an over-long logo URL', async () => {
    await expect(
      svc.update(TEST_ORG.id, { logoUrl: `https://x.test/${'a'.repeat(2100)}` }),
    ).rejects.toBeInstanceOf(InvalidLogoUrlError);
  });

  it('accepts an https URL, and null to clear it', async () => {
    await expect(
      svc.update(TEST_ORG.id, { logoUrl: 'https://cdn.example.com/logo.png' }),
    ).resolves.toBeDefined();
    await expect(svc.update(TEST_ORG.id, { logoUrl: null })).resolves.toBeDefined();
  });
});

describe('OrganizationService URL key aliases', () => {
  let prisma: MockPrismaClient;
  let svc: OrganizationService;

  beforeEach(() => {
    prisma = createMockPrisma();
    svc = new OrganizationService(prisma as never);
    prisma.organization.findUnique.mockResolvedValue({ urlKey: 'old-key' });
    prisma.organization.update.mockResolvedValue({ ...TEST_ORG, urlKey: 'new-key' });
    prisma.organizationUrlKeyAlias.findUnique.mockResolvedValue(null);
  });

  it('retires the old key to an alias in the same transaction as the rename', async () => {
    await svc.update(TEST_ORG.id, { urlKey: 'new-key' });
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(prisma.organizationUrlKeyAlias.create).toHaveBeenCalledWith({
      data: { organizationId: TEST_ORG.id, urlKey: 'old-key' },
    });
  });

  it('refuses a key another workspace used to have', async () => {
    prisma.organizationUrlKeyAlias.findUnique.mockResolvedValue({
      id: 'a1',
      organizationId: 'someone-else',
    });
    await expect(svc.update(TEST_ORG.id, { urlKey: 'new-key' })).rejects.toBeInstanceOf(
      UrlKeyTakenError,
    );
    expect(prisma.organization.update).not.toHaveBeenCalled();
  });

  it('lets a workspace take back its own retired key', async () => {
    prisma.organizationUrlKeyAlias.findUnique.mockResolvedValue({
      id: 'a1',
      organizationId: TEST_ORG.id,
    });
    await svc.update(TEST_ORG.id, { urlKey: 'new-key' });
    expect(prisma.organizationUrlKeyAlias.delete).toHaveBeenCalledWith({ where: { id: 'a1' } });
  });

  it('does not create an alias when the key is unchanged or only the name changes', async () => {
    await svc.update(TEST_ORG.id, { urlKey: 'old-key' });
    await svc.update(TEST_ORG.id, { name: 'Renamed' });
    expect(prisma.organizationUrlKeyAlias.create).not.toHaveBeenCalled();
  });

  it('refuses to register a workspace under a retired key', async () => {
    prisma.organizationUrlKeyAlias.findUnique.mockResolvedValue({ id: 'a1' });
    await expect(
      svc.createWithOwner(TEST_USER.id, { name: 'Squat', urlKey: 'old-key' }),
    ).rejects.toBeInstanceOf(UrlKeyTakenError);
    expect(prisma.organization.create).not.toHaveBeenCalled();
  });

  it('resolves a retired key to its current workspace', async () => {
    prisma.organizationUrlKeyAlias.findUnique.mockResolvedValue({
      organization: { id: TEST_ORG.id, urlKey: 'new-key' },
    });
    expect(await svc.findByRetiredUrlKey('old-key')).toEqual({
      id: TEST_ORG.id,
      urlKey: 'new-key',
    });
  });
});
