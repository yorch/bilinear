import type {
  Organization,
  OrganizationMember,
  OrganizationRole,
  PrismaClient,
} from '../../generated/prisma';
import { isReservedUrlKey } from '../../lib/url-key';
import { assertMaxLength, MAX_LOGO_URL_LENGTH, MAX_ORGANIZATION_NAME_LENGTH } from '../lib/limits';

const URL_KEY_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

export const VALID_ROLES = ['owner', 'admin', 'member', 'guest'] as const;
export type OrgRole = (typeof VALID_ROLES)[number];

export interface OrganizationCreateInput {
  name: string;
  urlKey: string;
}

export class InvalidUrlKeyError extends Error {
  constructor() {
    super('URL key must be 3-63 characters, lowercase alphanumeric and hyphens only');
    this.name = 'InvalidUrlKeyError';
  }
}

export class InvalidOrganizationNameError extends Error {
  constructor(message = 'Organization name must not be blank') {
    super(message);
    this.name = 'InvalidOrganizationNameError';
  }
}

export class InvalidLogoUrlError extends Error {
  constructor() {
    super(`Logo URL must be an http(s) URL of at most ${MAX_LOGO_URL_LENGTH} characters`);
    this.name = 'InvalidLogoUrlError';
  }
}

/**
 * Matches on the error's `code`, not `instanceof Prisma.PrismaClientKnownRequestError`.
 * The bundler can load the Prisma runtime into more than one chunk (always in
 * dev after a hot reload), and an error thrown by one copy is not an instance
 * of the class the other one exports — the check then silently fails and a
 * taken URL key surfaces as "Internal server error".
 */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

/**
 * Shape check plus the reserved-route check. A reserved key is reported as
 * taken (it is — by a route), so the client's existing "taken" handling and
 * suggestion apply unchanged.
 */
function assertUsableUrlKey(urlKey: string): void {
  if (!URL_KEY_RE.test(urlKey)) {
    throw new InvalidUrlKeyError();
  }
  if (isReservedUrlKey(urlKey)) {
    throw new UrlKeyTakenError();
  }
}

function assertUsableName(name: string): void {
  if (name.trim().length === 0) {
    throw new InvalidOrganizationNameError();
  }
  assertMaxLength(
    name,
    MAX_ORGANIZATION_NAME_LENGTH,
    m => new InvalidOrganizationNameError(m),
    'Organization name',
  );
}

export class UrlKeyTakenError extends Error {
  constructor() {
    super('This URL key is already taken');
    this.name = 'UrlKeyTakenError';
  }
}

export class InvalidRoleError extends Error {
  constructor() {
    super('Invalid role');
    this.name = 'InvalidRoleError';
  }
}

export class MemberNotFoundError extends Error {
  constructor() {
    super('Member not found');
    this.name = 'MemberNotFoundError';
  }
}

export class OwnerRoleRequiredError extends Error {
  constructor() {
    super('Only an owner can manage another owner');
    this.name = 'OwnerRoleRequiredError';
  }
}

export class LastOwnerError extends Error {
  constructor() {
    super('An organization must keep at least one owner');
    this.name = 'LastOwnerError';
  }
}

export class CannotRemoveSelfError extends Error {
  constructor() {
    super('You cannot remove yourself from a workspace');
    this.name = 'CannotRemoveSelfError';
  }
}

export class OrganizationService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Update a workspace's own identity: display name, logo, and URL key.
   *
   * There was no such mutation before — `logoUrl` was a column with a reader
   * and no writer, and an owner could not rename their own workspace at all.
   *
   * `urlKey` is validated and its uniqueness violation remapped the same way
   * `createWithOwner` does, because changing it is the same operation as
   * choosing it. Note that the old key is retired to an alias row, so existing
   * workspace URLs redirect to the new one and nobody else can claim the old
   * key. The resolver gates this on owner/admin.
   */
  async update(
    orgId: string,
    input: { logoUrl?: string | null; name?: string; urlKey?: string },
  ): Promise<Organization> {
    if (input.urlKey !== undefined) {
      assertUsableUrlKey(input.urlKey);
    }
    if (input.name !== undefined) {
      assertUsableName(input.name);
    }
    // `null` clears the logo and is valid; a string must be a bounded http(s)
    // URL. `data:` and `javascript:` are refused outright — nothing renders
    // this yet, and it should not become an XSS sink the day something does.
    if (typeof input.logoUrl === 'string' && !isStorableLogoUrl(input.logoUrl)) {
      throw new InvalidLogoUrlError();
    }
    try {
      return await this.prisma.$transaction(async tx => {
        const data = {
          ...(input.name !== undefined ? { name: input.name } : {}),
          // `logoUrl` is nullable, so `null` is a meaningful value (clear it)
          // and must be distinguished from `undefined` (leave it alone).
          ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl } : {}),
        };
        if (input.urlKey === undefined) {
          return tx.organization.update({ data, where: { id: orgId } });
        }
        const current = await tx.organization.findUnique({
          select: { urlKey: true },
          where: { id: orgId },
        });
        if (!current || current.urlKey === input.urlKey) {
          return tx.organization.update({ data, where: { id: orgId } });
        }
        // The new key may be one this org used to have (switching back); it
        // may not be another org's retired key.
        const alias = await tx.organizationUrlKeyAlias.findUnique({
          where: { urlKey: input.urlKey },
        });
        if (alias && alias.organizationId !== orgId) {
          throw new UrlKeyTakenError();
        }
        if (alias) {
          await tx.organizationUrlKeyAlias.delete({ where: { id: alias.id } });
        }
        const updated = await tx.organization.update({
          data: { ...data, urlKey: input.urlKey },
          where: { id: orgId },
        });
        // Retire, don't free: old links keep resolving (to a redirect) and
        // nobody else can claim the key and receive them.
        await tx.organizationUrlKeyAlias.create({
          data: { organizationId: orgId, urlKey: current.urlKey },
        });
        return updated;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new UrlKeyTakenError();
      }
      throw err;
    }
  }

  /**
   * The organization that used to own `urlKey`, if any — what the workspace
   * layout redirects an old link to. Null for a key that was never retired.
   */
  async findByRetiredUrlKey(urlKey: string): Promise<{ id: string; urlKey: string } | null> {
    const alias = await this.prisma.organizationUrlKeyAlias.findUnique({
      select: { organization: { select: { id: true, urlKey: true } } },
      where: { urlKey },
    });
    return alias?.organization ?? null;
  }

  /**
   * Create an organization and the founding `owner` membership atomically.
   * Validates the URL key shape up-front and remaps Prisma's P2002 unique
   * constraint violation to a typed UrlKeyTakenError so resolvers do not
   * have to know about Prisma errors.
   */
  async createWithOwner(userId: string, input: OrganizationCreateInput): Promise<Organization> {
    assertUsableUrlKey(input.urlKey);
    assertUsableName(input.name);

    try {
      return await this.prisma.$transaction(async tx => {
        // A retired key still belongs to the workspace that renamed away from it.
        const retired = await tx.organizationUrlKeyAlias.findUnique({
          select: { id: true },
          where: { urlKey: input.urlKey },
        });
        if (retired) {
          throw new UrlKeyTakenError();
        }
        const org = await tx.organization.create({
          data: { name: input.name, urlKey: input.urlKey },
        });

        await tx.organizationMember.create({
          data: {
            organizationId: org.id,
            role: 'owner',
            userId,
          },
        });

        return org;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new UrlKeyTakenError();
      }
      throw err;
    }
  }

  /**
   * Update a member's role within an organization. The caller is responsible
   * for authorizing the request (typically via requireOrgRole(["owner",
   * "admin"])). Returns the updated membership row so resolvers can emit a
   * SyncAction without re-querying.
   */
  async updateMemberRole(
    orgId: string,
    userId: string,
    role: OrganizationRole,
    actorRole: string,
  ): Promise<OrganizationMember> {
    if (!VALID_ROLES.includes(role as OrgRole)) {
      throw new InvalidRoleError();
    }

    return this.prisma.$transaction(async tx => {
      await this.lockOwners(tx, orgId);
      const membership = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: orgId, userId } },
      });
      if (!membership) {
        throw new MemberNotFoundError();
      }

      // Only an owner may hand out or take away ownership. The resolver's
      // `requireOrgRole(['owner', 'admin'])` gate alone let an admin promote
      // anyone — including themselves via a second account — to owner, and
      // demote the real owners: a full privilege escalation reachable from
      // the ordinary members list.
      if ((role === 'owner' || membership.role === 'owner') && actorRole !== 'owner') {
        throw new OwnerRoleRequiredError();
      }

      // Demoting the last owner would leave the workspace with nobody able to
      // manage ownership at all — the same reasoning as the last-platform-admin
      // guard in the /admin console.
      if (membership.role === 'owner' && role !== 'owner') {
        await this.assertNotLastOwner(tx, orgId, userId);
      }

      return tx.organizationMember.update({
        data: { role },
        where: { organizationId_userId: { organizationId: orgId, userId } },
      });
    });
  }

  /**
   * Remove someone from the organization: drop the org membership and every
   * team membership they hold inside it, atomically.
   *
   * The single writer for membership removal — SCIM deprovisioning
   * (`deactivateUser` / `DELETE /Users/:id`) routes through here too. It
   * used to hand-roll the same two deletes, which meant the two paths had
   * already drifted: an IdP deactivating the sole owner stranded the
   * workspace, because only this side had the last-owner guard.
   * `user.active` is deliberately untouched: that flag is global, and
   * removing someone from one workspace must not sign them out of the
   * others.
   *
   * Returns the removed membership row so the resolver can emit a SyncAction
   * without re-querying a row that no longer exists.
   */
  async removeMember(
    orgId: string,
    userId: string,
    actor: { userId: string; role: string } | null,
  ): Promise<OrganizationMember> {
    // `actor: null` means a system caller — today SCIM deprovisioning, which
    // acts on an IdP's instruction rather than a person's. The interpersonal
    // guards (you can't remove yourself; only an owner manages an owner)
    // don't apply to it, but the structural one does: the last owner guard
    // holds for every caller, because an org with no owner is broken however
    // it got that way.
    if (actor && userId === actor.userId) {
      // Leaving is a different operation with different consequences (you
      // lose your own access, and the last owner leaving strands the
      // workspace), so it is not silently folded into "remove a member".
      throw new CannotRemoveSelfError();
    }

    return this.deleteMembership(orgId, userId, role => {
      if (role === 'owner' && actor && actor.role !== 'owner') {
        throw new OwnerRoleRequiredError();
      }
    });
  }

  /**
   * The caller gives up their own membership.
   *
   * Deliberately a separate entry point from `removeMember`, which refuses
   * self-removal, because the two differ in who bears the consequence:
   * removal is done *to* someone by an admin, leaving is done *by* you and
   * costs you your own access. Folding them together would have meant either
   * dropping `removeMember`'s self-guard — so a mis-click on your own row in
   * the members list silently ejects you — or giving "leave" an admin-only
   * permission check it should not have.
   *
   * What they *do* share is the write: both route through the same
   * transaction, so leaving cascades team memberships exactly like removal
   * and inherits the last-owner guard. An owner may leave only once another
   * owner exists; otherwise the workspace is stranded with no one able to
   * manage it, and — unlike being removed — there is no second party in the
   * room to notice.
   *
   * `user.active` is untouched: this is one workspace, not the account.
   */
  async leaveOrganization(orgId: string, userId: string): Promise<OrganizationMember> {
    return this.deleteMembership(orgId, userId);
  }

  /**
   * The single write shared by removal and leaving. Team memberships go in
   * the same transaction as the org membership: a user left holding team rows
   * in an org they are not a member of is a state every team query would have
   * to defend against.
   */
  private async deleteMembership(
    orgId: string,
    userId: string,
    authorize?: (role: string) => void,
  ): Promise<OrganizationMember> {
    return this.prisma.$transaction(async tx => {
      await this.lockOwners(tx, orgId);
      const membership = await tx.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: orgId, userId } },
      });
      if (!membership) {
        throw new MemberNotFoundError();
      }
      authorize?.(membership.role);
      if (membership.role === 'owner') {
        await this.assertNotLastOwner(tx, orgId, userId);
      }

      await tx.teamMembership.deleteMany({
        where: { team: { organizationId: orgId }, userId },
      });
      // Pending reminders are personal to a workspace the user is leaving; the
      // sweep also consumes any it races past without notifying.
      await tx.issueReminder.deleteMany({ where: { organizationId: orgId, userId } });
      // Otherwise re-joining later would silently resume old subscriptions.
      await tx.notificationSubscription.deleteMany({
        where: { issue: { organizationId: orgId }, userId },
      });
      // Project membership shows a project hidden behind private teams, so it
      // must not outlast the workspace membership either.
      await tx.projectMember.deleteMany({
        where: { project: { organizationId: orgId }, userId },
      });
      return tx.organizationMember.delete({
        where: { organizationId_userId: { organizationId: orgId, userId } },
      });
    });
  }

  /**
   * Serialises every change to who is a member or owner of one organization
   * until the transaction ends, so the last-owner count cannot go stale between
   * the check and the write: two owners demoting each other would otherwise
   * each see the other and leave none.
   */
  private async lockOwners(tx: Pick<PrismaClient, '$queryRaw'>, orgId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`org-owners:${orgId}`}, 0))) AS l`;
  }

  private async assertNotLastOwner(
    tx: Pick<PrismaClient, 'organizationMember'>,
    orgId: string,
    userId: string,
  ): Promise<void> {
    const otherOwners = await tx.organizationMember.count({
      where: { organizationId: orgId, role: 'owner', userId: { not: userId } },
    });
    if (otherOwners === 0) {
      throw new LastOwnerError();
    }
  }

  async findById(orgId: string): Promise<Organization | null> {
    return this.prisma.organization.findUnique({ where: { id: orgId } });
  }

  /** Look up just the urlKey for slug-derivation paths so callers don't
   *  pull a full org row when they only need one column. */
  async getUrlKey(orgId: string): Promise<string | null> {
    const row = await this.prisma.organization.findUnique({
      select: { urlKey: true },
      where: { id: orgId },
    });
    return row?.urlKey ?? null;
  }

  /** Returns the role string for `userId` in `orgId`, or null if not a
   *  member. Use this when the caller needs to branch on role; for plain
   *  yes/no membership use `isMember`. */
  async getMemberRole(orgId: string, userId: string): Promise<string | null> {
    const row = await this.prisma.organizationMember.findUnique({
      select: { role: true },
      where: { organizationId_userId: { organizationId: orgId, userId } },
    });
    return row?.role ?? null;
  }

  /** Whether `userId` belongs to `orgId`. Used by membership-gated mutations
   *  that need a yes/no answer without leaking the role. */
  async isMember(orgId: string, userId: string): Promise<boolean> {
    const row = await this.prisma.organizationMember.findUnique({
      select: { id: true },
      where: { organizationId_userId: { organizationId: orgId, userId } },
    });
    return row !== null;
  }
}

function isStorableLogoUrl(value: string): boolean {
  if (value.length > MAX_LOGO_URL_LENGTH) {
    return false;
  }
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}
