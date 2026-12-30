import type { PrismaClient, Team } from '../../generated/prisma';
import { Prisma } from '../../generated/prisma';
import { childLogger } from '../lib/logger';
import { broadcastMembership, joinOrganization } from '../lib/membership-sync';
import type { AuditLogService } from './audit-log.service';
import { MemberNotFoundError, OrganizationService } from './organization.service';
import { type SyncActionRow, type SyncService, USER_SYNC_OMIT } from './sync.service';
import { TeamService } from './team.service';
import { deriveInitials, isFirstUser, UserService } from './user.service';

type ProvisioningSync = Pick<SyncService, 'createSyncAction' | 'publish' | 'recordSyncAction'>;

const log = childLogger({ module: 'scim-provisioning' });

const MAX_TEAM_KEY_LENGTH = 10;
const MAX_KEY_ATTEMPTS = 3;

/**
 * What a directory (SCIM) may do to an org: provision people, and map its
 * groups onto teams.
 *
 * Every write goes through the service the app itself uses for that write and
 * is announced with the same SyncActions as the matching GraphQL mutation.
 * `orgId` comes from the SCIM token; callers resolve teams within it first.
 * What actually changed is written to the workspace's audit log, with no user:
 * the directory acted. Names go in the metadata because the person or team may
 * be gone by the time someone reads it.
 */
export class ScimProvisioningService {
  private readonly organization: OrganizationService;
  private readonly team: TeamService;
  private readonly user: UserService;

  constructor(
    private prisma: PrismaClient,
    private sync: ProvisioningSync,
    private auditLog: Pick<AuditLogService, 'log'>,
  ) {
    this.organization = new OrganizationService(prisma);
    this.team = new TeamService(prisma);
    this.user = new UserService(prisma);
  }

  // ── Users ─────────────────────────────────────────────────────────────────

  /**
   * The account for `email`, created if there is none. An existing account is
   * returned untouched: `User` is global, so its profile is not this org's to
   * write (see `renameUser`), and neither is `active`.
   */
  async findOrCreateUser(email: string, name: string | undefined): Promise<{ id: string }> {
    const resolvedName = name ?? email;
    return this.prisma.user.upsert({
      create: {
        displayName: resolvedName,
        email,
        initials: deriveInitials(resolvedName),
        // The first account of a deployment is its platform admin.
        isPlatformAdmin: await isFirstUser(this.prisma),
        name: resolvedName,
      },
      select: { id: true },
      update: {},
      where: { email },
    });
  }

  async addUser(orgId: string, userId: string): Promise<void> {
    const alreadyMember = await this.prisma.organizationMember.findUnique({
      select: { id: true },
      where: { organizationId_userId: { organizationId: orgId, userId } },
    });
    await joinOrganization(this.prisma, this.sync, orgId, userId, 'member');
    if (!alreadyMember) {
      await this.logUser('scim.user_provisioned', orgId, userId);
    }
  }

  /**
   * Remove a user from this org. Delegates to `OrganizationService.removeMember`
   * so the last-owner guard applies (it throws `LastOwnerError`); `actor: null`
   * marks a system caller, exempt from the rules about people. Someone already
   * gone is a no-op, since directories retry.
   */
  async removeUser(orgId: string, userId: string): Promise<void> {
    try {
      const removed = await this.organization.removeMember(orgId, userId, null);
      await broadcastMembership(this.sync, orgId, 'D', removed);
      await this.logUser('scim.user_deprovisioned', orgId, userId);
    } catch (err) {
      if (!(err instanceof MemberNotFoundError)) {
        throw err;
      }
    }
  }

  /**
   * Whether this org's directory has managed the person before. Someone it
   * deprovisioned has no membership row left, so the audit trail is what tells
   * them apart from a stranger in another workspace.
   */
  async hasManagedUser(orgId: string, userId: string): Promise<boolean> {
    const entry = await this.prisma.auditLogEntry.findFirst({
      select: { id: true },
      where: {
        action: { in: ['scim.user_deprovisioned', 'scim.user_provisioned'] },
        organizationId: orgId,
        resourceId: userId,
      },
    });
    return entry !== null;
  }

  /**
   * Record that the directory submitted someone as inactive: an account exists
   * for the address, and this org was given nothing but its id. Deliberately
   * its own action, not `scim.user_provisioned` — that one makes
   * `hasManagedUser` true, which would hand the org the stored profile of an
   * account it has never admitted. The metadata carries the submitted address
   * only, for the same reason.
   */
  recordStagedUser(orgId: string, userId: string, email: string): void {
    void this.auditLog.log({
      action: 'scim.user_staged',
      metadata: { name: email },
      orgId,
      resourceId: userId,
      resourceType: 'OrganizationMember',
    });
  }

  /**
   * Rename a member, but only one who belongs to no other org: the name is
   * shown in every workspace the person is in, and any org's admin can mint a
   * SCIM token. Otherwise the name is left alone, which is not an error — the
   * directory reads the stored name back from the response.
   */
  async renameUser(orgId: string, userId: string, name: string): Promise<void> {
    const memberships = await this.prisma.organizationMember.findMany({
      select: { organizationId: true },
      where: { userId },
    });
    if (memberships.length !== 1 || memberships[0].organizationId !== orgId) {
      return;
    }
    const recorded = await this.prisma.$transaction(
      async (tx): Promise<SyncActionRow | undefined> => {
        const { changed } = await this.user.updateProfile(userId, { name }, tx);
        const user = changed
          ? await tx.user.findUnique({ omit: USER_SYNC_OMIT, where: { id: userId } })
          : null;
        return user ? this.sync.recordSyncAction(tx, orgId, 'U', 'User', userId, user) : undefined;
      },
    );
    if (recorded) {
      this.sync.publish(recorded);
      await this.logUser('scim.user_updated', orgId, userId);
    }
  }

  // ── Groups (teams) ────────────────────────────────────────────────────────

  /** Create a team for a directory group. It starts with no owner. */
  async createGroup(orgId: string, name: string): Promise<Team> {
    for (let attempt = 1; ; attempt++) {
      try {
        const key = await this.freeTeamKey(orgId, name);
        const { states, team } = await this.team.create(orgId, null, { key, name });
        for (const state of states) {
          await this.sync.createSyncAction(orgId, 'I', 'WorkflowState', state.id, state);
        }
        await this.sync.createSyncAction(orgId, 'I', 'Team', team.id, team);
        this.logGroup('scim.group_created', orgId, team.id, { name });
        return team;
      } catch (err) {
        // Another create took the key between the read and the insert.
        if (!hasPrismaCode(err, 'P2002') || attempt >= MAX_KEY_ATTEMPTS) {
          throw err;
        }
      }
    }
  }

  async renameGroup(orgId: string, team: Pick<Team, 'displayName' | 'id'>, name: string) {
    if (team.displayName === name) {
      return;
    }
    const { team: updated } = await this.team.update(team.id, { name });
    await this.sync.createSyncAction(orgId, 'U', 'Team', updated.id, updated);
    this.logGroup('scim.group_updated', orgId, team.id, { name, previousName: team.displayName });
  }

  /** Archive the team together with its issues, as deleting it in the app does. */
  async deleteGroup(orgId: string, team: Pick<Team, 'displayName' | 'id'>): Promise<void> {
    await this.team.delete(team.id, { issueAction: 'DELETE' });
    await this.sync.createSyncAction(orgId, 'D', 'Team', team.id, null);
    this.logGroup('scim.group_deleted', orgId, team.id, { name: team.displayName });
  }

  /** Add users to a team. Ids that are not members of this org are skipped. */
  async addGroupMembers(orgId: string, teamId: string, userIds: string[]): Promise<void> {
    if (userIds.length === 0) {
      return;
    }
    const [orgMembers, existing, roles] = await Promise.all([
      this.prisma.organizationMember.findMany({
        select: { role: true, userId: true },
        where: { organizationId: orgId, userId: { in: userIds } },
      }),
      this.prisma.teamMembership.findMany({
        select: { userId: true },
        where: { teamId, userId: { in: userIds } },
      }),
      this.prisma.teamMemberRole.findMany({
        select: { role: true, userId: true },
        where: { teamId, userId: { in: userIds } },
      }),
    ]);
    const already = new Set(existing.map(m => m.userId));
    // The role row outlives a membership. Keep it, or a directory that removes
    // and re-adds a guest would promote them.
    const added: string[] = [];
    const roleByUser = new Map(roles.map(r => [r.userId, r.role]));
    for (const { role: orgRole, userId } of orgMembers) {
      if (already.has(userId)) {
        continue;
      }
      const role = roleByUser.get(userId) ?? (orgRole === 'guest' ? 'guest' : 'member');
      try {
        const membership = await this.team.addMember(teamId, userId, false, role);
        await this.sync.createSyncAction(orgId, 'I', 'TeamMembership', membership.id, membership);
        added.push(userId);
      } catch (err) {
        // Added concurrently: the other writer announces it.
        if (!hasPrismaCode(err, 'P2002')) {
          throw err;
        }
      }
    }
    await this.logRoster(orgId, teamId, 'added', added);
  }

  /** Remove users from a team; `'all'` empties it. */
  async removeGroupMembers(
    orgId: string,
    teamId: string,
    userIds: string[] | 'all',
  ): Promise<void> {
    await this.removeMemberships(orgId, teamId, userIds === 'all' ? undefined : { in: userIds });
  }

  /** Make the team's roster exactly `userIds` (minus ids outside this org). */
  async replaceGroupMembers(orgId: string, teamId: string, userIds: string[]): Promise<void> {
    await this.removeMemberships(orgId, teamId, { notIn: userIds });
    await this.addGroupMembers(orgId, teamId, userIds);
  }

  private async removeMemberships(
    orgId: string,
    teamId: string,
    userId: { in: string[] } | { notIn: string[] } | undefined,
  ): Promise<void> {
    const memberships = await this.prisma.teamMembership.findMany({
      select: { id: true, userId: true },
      where: { teamId, userId },
    });
    const removed: string[] = [];
    for (const membership of memberships) {
      try {
        await this.team.removeMember(membership.id);
      } catch (err) {
        // Removed concurrently: the other writer announces it.
        if (hasPrismaCode(err, 'P2025')) {
          continue;
        }
        throw err;
      }
      // Carries the user id so the removed person's own client drops the team.
      await this.sync.createSyncAction(orgId, 'D', 'TeamMembership', membership.id, {
        id: membership.id,
        teamId,
        userId: membership.userId,
      });
      removed.push(membership.userId);
    }
    await this.logRoster(orgId, teamId, 'removed', removed);
  }

  // ── Audit ─────────────────────────────────────────────────────────────────

  private async logUser(
    action: 'scim.user_deprovisioned' | 'scim.user_provisioned' | 'scim.user_updated',
    orgId: string,
    userId: string,
  ): Promise<void> {
    const [user] = await this.describeUsers([userId]);
    void this.auditLog.log({
      action,
      metadata: { name: user ?? null },
      orgId,
      resourceId: userId,
      resourceType: 'OrganizationMember',
    });
  }

  private logGroup(
    action: 'scim.group_created' | 'scim.group_deleted' | 'scim.group_updated',
    orgId: string,
    teamId: string,
    metadata: Record<string, unknown>,
  ): void {
    void this.auditLog.log({
      action,
      metadata,
      orgId,
      resourceId: teamId,
      resourceType: 'Team',
    });
  }

  private async logRoster(
    orgId: string,
    teamId: string,
    change: 'added' | 'removed',
    userIds: string[],
  ): Promise<void> {
    if (userIds.length > 0) {
      const [people, name] = await Promise.all([
        this.describeUsers(userIds),
        this.teamName(teamId),
      ]);
      this.logGroup('scim.group_updated', orgId, teamId, {
        [change]: people,
        ...(name ? { name } : {}),
      });
    }
  }

  private async teamName(teamId: string): Promise<string | null> {
    try {
      const team = await this.prisma.team.findUnique({
        select: { displayName: true },
        where: { id: teamId },
      });
      return team?.displayName ?? null;
    } catch (err) {
      log.warn({ err, teamId }, 'could not name a team for the audit log');
      return null;
    }
  }

  /** `Name <email>` for each id. A failed lookup must not fail the write it describes. */
  private async describeUsers(userIds: string[]): Promise<string[]> {
    try {
      const users = await this.prisma.user.findMany({
        select: { displayName: true, email: true },
        where: { id: { in: userIds } },
      });
      return users.map(u => `${u.displayName} <${u.email}>`);
    } catch (err) {
      log.error({ err }, 'could not name users for the audit log');
      return userIds;
    }
  }

  /**
   * A key derived from the group name: its letters, plus a letter suffix (keys
   * are A-Z only) when that is taken. Archived teams still hold their keys.
   */
  private async freeTeamKey(orgId: string, name: string): Promise<string> {
    const teams = await this.prisma.team.findMany({
      select: { key: true },
      where: { organizationId: orgId },
    });
    const taken = new Set(teams.map(t => t.key));
    const base = name.toUpperCase().replace(/[^A-Z]/g, '') || 'TEAM';
    for (let n = 0; ; n++) {
      const suffix = letterSuffix(n);
      const key = base.slice(0, MAX_TEAM_KEY_LENGTH - suffix.length) + suffix;
      if (!taken.has(key)) {
        return key;
      }
    }
  }
}

/** 0 → '', 1 → 'A', 26 → 'Z', 27 → 'AA', … */
function letterSuffix(n: number): string {
  let suffix = '';
  for (let rest = n; rest > 0; rest = Math.floor((rest - 1) / 26)) {
    suffix = String.fromCharCode(65 + ((rest - 1) % 26)) + suffix;
  }
  return suffix;
}

function hasPrismaCode(err: unknown, code: string): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === code;
}
