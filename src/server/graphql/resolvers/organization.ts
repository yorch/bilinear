import { GraphQLError } from 'graphql';
import type {
  Organization,
  OrganizationInvite,
  OrganizationMember,
  OrganizationRole,
} from '../../../generated/prisma';
import { childLogger } from '../../lib/logger';
import { announceJoin, announceTeamJoins, broadcastMembership } from '../../lib/membership-sync';
import {
  boundOrgId,
  clearOrgSession,
  refuseImpersonation,
  refuseSsoSession,
  requireAuth,
  requireOrgRole,
  requireSessionAuth,
  requireUserId,
} from '../../middleware/auth';
import {
  CannotRemoveSelfError,
  InvalidLogoUrlError,
  InvalidOrganizationNameError,
  InvalidRoleError,
  InvalidUrlKeyError,
  LastOwnerError,
  MemberNotFoundError,
  OwnerRoleRequiredError,
  UrlKeyTakenError,
} from '../../services/organization.service';
import {
  AlreadyMemberError,
  InvalidInviteEmailError,
  InvalidInviteTeamError,
  InviteEmailFailedError,
  InviteEmailMismatchError,
  InviteNotFoundError,
  InviteRateLimitedError,
  InviteRoleNotAllowedError,
  TooManyInvitesError,
} from '../../services/organization-invite.service';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';

const log = childLogger({ module: 'resolver/organization' });

/**
 * Re-issue the caller's session against `organization` and build the shared
 * `EnterOrganizationPayload`. Creating a workspace, switching to one, and
 * accepting an invitation to one all end this way; the tail was written out
 * three times, which is one place per way for it to drift.
 */
async function enterOrganization(
  ctx: GraphQLContext & { userId: string },
  organization: Organization,
) {
  const tokenPair = await ctx.services.auth.reissueTokens(
    ctx.userId,
    organization.id,
    ctx.ssoOrgId ?? null,
  );
  return {
    accessToken: tokenPair.accessToken,
    expiresIn: tokenPair.expiresIn,
    organization,
    refreshToken: tokenPair.refreshToken,
    success: true,
  };
}

/**
 * Map the membership-management service errors onto GraphQL codes. They all
 * surface through the same members UI, so keeping the mapping in one place
 * stops the four mutations that raise them from drifting apart.
 */
function rethrowMembershipError(err: unknown): never {
  if (
    err instanceof InvalidRoleError ||
    err instanceof InvalidInviteEmailError ||
    err instanceof InvalidInviteTeamError ||
    err instanceof AlreadyMemberError ||
    err instanceof TooManyInvitesError ||
    err instanceof CannotRemoveSelfError ||
    err instanceof LastOwnerError
  ) {
    throw new GraphQLError(err.message, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  if (err instanceof OwnerRoleRequiredError || err instanceof InviteRoleNotAllowedError) {
    throw new GraphQLError(err.message, { extensions: { code: 'FORBIDDEN' } });
  }
  if (err instanceof MemberNotFoundError) {
    throw new GraphQLError(err.message, { extensions: { code: 'NOT_FOUND' } });
  }
  if (err instanceof InviteRateLimitedError) {
    throw new GraphQLError(err.message, { extensions: { code: 'RATELIMITED' } });
  }
  if (err instanceof InviteEmailFailedError) {
    // The invitation was rolled back, so this is actionable: the admin can
    // retry. Passed through `formatError` rather than masked — see the
    // EMAIL_SEND_FAILED entry in CLIENT_ERROR_CODES.
    throw new GraphQLError(err.message, { extensions: { code: 'EMAIL_SEND_FAILED' } });
  }
  throw err;
}

export const organizationResolvers = {
  Mutation: {
    aiSettingsUpdate: async (
      _parent: unknown,
      { enabled }: { enabled: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);
      const organization = await ctx.prisma.organization.update({
        data: { aiEnabled: enabled },
        where: { id: ctx.orgId },
      });
      // Organization is part of the synced dataset — broadcast so other clients
      // pick up the toggle without a refresh. The settings blobs are stripped
      // centrally by `recordSyncAction` (see SYNC_PAYLOAD_OMITTED_FIELDS), so
      // this passes the row through rather than filtering it here.
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Organization',
        organization.id,
        organization,
      );
      audit(ctx, 'organization.ai_settings_updated', 'Organization', ctx.orgId, { enabled });
      return { lastSyncId: sync.id.toString(), organization, success: true };
    },

    organizationCreate: async (
      _parent: unknown,
      { input }: { input: { name: string; urlKey: string } },
      ctx: GraphQLContext,
    ) => {
      requireUserId(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      refuseSsoSession(ctx);

      let organization: Organization;
      try {
        organization = await ctx.services.organization.createWithOwner(ctx.userId, input);
      } catch (err) {
        if (err instanceof UrlKeyTakenError) {
          // `reason` lets the onboarding form pin the message to the URL field
          // (and offer an alternative) without matching on message text.
          throw new GraphQLError(err.message, {
            extensions: { code: 'BAD_USER_INPUT', reason: 'URL_KEY_TAKEN' },
          });
        }
        if (err instanceof InvalidUrlKeyError || err instanceof InvalidOrganizationNameError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }

      return enterOrganization(ctx, organization);
    },

    organizationInviteAccept: async (
      _parent: unknown,
      { id, token }: { id?: string | null; token?: string | null },
      ctx: GraphQLContext,
    ) => {
      // `requireUserId`: the accepting session is frequently a brand-new
      // account with no organization at all, so it has no `orgId` to require.
      requireUserId(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      refuseSsoSession(ctx);
      const by = token ? { token } : id ? { id } : null;
      if (!by) {
        throw new GraphQLError('Either token or id is required', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }

      let accepted: Awaited<ReturnType<typeof ctx.services.organizationInvite.accept>>;
      try {
        accepted = await ctx.services.organizationInvite.accept(by, ctx.userId);
      } catch (err) {
        if (err instanceof InviteNotFoundError) {
          throw new GraphQLError(err.message, { extensions: { code: 'NOT_FOUND' } });
        }
        if (err instanceof InviteEmailMismatchError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'FORBIDDEN', invitedEmail: err.invitedEmail },
          });
        }
        throw err;
      }

      // Land the user in the workspace they just joined, same handoff as
      // organizationSwitch — otherwise they'd accept and stay wherever they
      // were (or nowhere, for a new account).
      const organization = accepted.organization;

      // Tell the workspace it has a new member. Only on an actual join: a
      // re-clicked link that found an existing membership changed nothing,
      // and broadcasting an 'I' for it would claim otherwise. `announceJoin`
      // rather than a bare membership action because the bootstrap scopes
      // `users` to current members — a client already running has never heard
      // of this person, so the membership alone would be inert.
      if (accepted.created) {
        await announceJoin(ctx.prisma, ctx.services.sync, organization.id, accepted.membership);
      }
      await announceTeamJoins(ctx.services.sync, organization.id, accepted.teamMemberships);

      ctx.services.auditLog
        .log({
          action: 'member.invite_accepted',
          ipAddress: ctx.clientIp,
          metadata: { role: accepted.role },
          orgId: organization.id,
          resourceId: ctx.userId,
          resourceType: 'OrganizationMember',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return enterOrganization(ctx, organization);
    },

    organizationInviteCreate: async (
      _parent: unknown,
      {
        email,
        role,
        teamIds,
      }: { email: string; role: OrganizationRole; teamIds?: string[] | null },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const actorRole = requireOrgRole(ctx, ['owner', 'admin']);
      // A borrowed session must not leave a membership change behind it.
      refuseImpersonation(ctx);
      // Nor may an API key: an invitation (to `owner`, even) outlives revoking it.
      requireSessionAuth(ctx);

      let invite: Awaited<ReturnType<typeof ctx.services.organizationInvite.create>>;
      try {
        invite = await ctx.services.organizationInvite.create({
          actorRole,
          email,
          invitedById: ctx.userId,
          orgId: ctx.orgId,
          role,
          teamIds: teamIds ?? [],
        });
      } catch (err) {
        rethrowMembershipError(err);
      }

      ctx.services.auditLog
        .log({
          action: 'member.invited',
          ipAddress: ctx.clientIp,
          metadata: { email: invite.email, role: invite.role },
          orgId: ctx.orgId,
          resourceId: invite.id,
          resourceType: 'OrganizationInvite',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return { invite, success: true };
    },

    organizationInviteRevoke: async (
      _parent: unknown,
      { id }: { id: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);

      const revoked = await ctx.services.organizationInvite.revoke(ctx.orgId, id);
      if (!revoked) {
        throw new GraphQLError('This invitation is no longer valid', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      ctx.services.auditLog
        .log({
          action: 'member.invite_revoked',
          ipAddress: ctx.clientIp,
          orgId: ctx.orgId,
          resourceId: id,
          resourceType: 'OrganizationInvite',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return { success: true };
    },

    /**
     * The caller gives up their own membership in the session's org.
     *
     * Separate from `organizationMemberRemove`, which refuses self-removal on
     * purpose — see `OrganizationService.leaveOrganization`. Deliberately
     * needs no role gate: any member may leave, and the only structural
     * constraint (the last owner cannot) lives in the service, where removal
     * enforces it too.
     *
     * Returns a fresh session rather than just `success`. Leaving invalidates
     * the org the caller is standing in, so the response either moves them
     * into another workspace they hold or hands back an org-less session —
     * which still authenticates well enough to reach `viewerOrganizations`
     * and the create-workspace flow. Without this the client would be left
     * holding a token whose `orgId` names an org it was just ejected from,
     * and every subsequent request would silently drop the claim.
     */
    organizationLeave: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);

      const orgId = ctx.orgId;
      let left: OrganizationMember;
      try {
        left = await ctx.services.organization.leaveOrganization(orgId, ctx.userId);
      } catch (err) {
        rethrowMembershipError(err);
      }

      // Both the role and the org itself are now claims about a membership
      // that no longer exists — see `clearOrgSession` for why they have to go
      // together. `orgId` was captured above, so the rest of this resolver is
      // unaffected.
      clearOrgSession(ctx);

      const sync = await broadcastMembership(ctx.services.sync, orgId, 'D', left);

      ctx.services.auditLog
        .log({
          action: 'member.left',
          ipAddress: ctx.clientIp,
          metadata: { role: left.role },
          orgId,
          resourceId: ctx.userId,
          resourceType: 'OrganizationMember',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      // Re-issue into whichever workspace remains. Resolved *after* the
      // delete, and through the same usable-org filter login uses, so it can
      // neither pick the org just left nor land on a suspended one. Null when
      // nothing remains — an org-less session, not a redirect to a workspace
      // the caller never chose. An SSO session always ends up org-less: it was
      // only ever good for the workspace just left.
      const next = await ctx.services.user.getOrganizationForUser(ctx.userId, ctx);
      const tokenPair = await ctx.services.auth.reissueTokens(
        ctx.userId,
        next?.id ?? null,
        ctx.ssoOrgId ?? null,
      );
      return {
        accessToken: tokenPair.accessToken,
        expiresIn: tokenPair.expiresIn,
        lastSyncId: sync.id.toString(),
        organization: next ?? null,
        refreshToken: tokenPair.refreshToken,
        success: true,
      };
    },
    organizationMemberRemove: async (
      _parent: unknown,
      { userId }: { userId: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const actorRole = requireOrgRole(ctx, ['owner', 'admin']);
      // A borrowed session must not leave a membership change behind it.
      refuseImpersonation(ctx);

      let removed: OrganizationMember;
      try {
        removed = await ctx.services.organization.removeMember(ctx.orgId, userId, {
          role: actorRole,
          userId: ctx.userId,
        });
      } catch (err) {
        rethrowMembershipError(err);
      }

      // The roster is part of the synced dataset, so this lands: every open
      // client drops the row from `organizationMemberStore` and the members
      // list updates without a refetch.
      //
      // Access itself does not depend on it: the removed user's session loses
      // the org on its next request (extractAuthContext re-checks membership)
      // and the WebSocket server closes their socket when it relays this row.
      const sync = await broadcastMembership(ctx.services.sync, ctx.orgId, 'D', removed);

      ctx.services.auditLog
        .log({
          action: 'member.removed',
          ipAddress: ctx.clientIp,
          metadata: { removedRole: removed.role, targetUserId: userId },
          orgId: ctx.orgId,
          resourceId: userId,
          resourceType: 'OrganizationMember',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return { lastSyncId: sync.id.toString(), success: true };
    },

    organizationMemberUpdateRole: async (
      _parent: unknown,
      { userId, role }: { userId: string; role: OrganizationRole },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const actorRole = requireOrgRole(ctx, ['owner', 'admin']);
      // A borrowed session must not leave a membership change behind it.
      refuseImpersonation(ctx);

      let updated: OrganizationMember;
      try {
        updated = await ctx.services.organization.updateMemberRole(
          ctx.orgId,
          userId,
          role,
          actorRole,
        );
      } catch (err) {
        rethrowMembershipError(err);
      }

      // Same reasoning as `clearOrgSession` on leave: an admin is allowed to
      // demote themselves to `member`, and every later field in the same
      // document must see that, not the role cached before the mutation ran.
      if (userId === ctx.userId) {
        ctx.orgRole = updated.role;
      }

      const sync = await broadcastMembership(ctx.services.sync, ctx.orgId, 'U', updated);

      // Fire-and-forget audit log — errors are non-fatal
      ctx.services.auditLog
        .log({
          action: 'member.role_changed',
          ipAddress: ctx.clientIp,
          metadata: { newRole: role, targetUserId: userId },
          orgId: ctx.orgId,
          resourceId: userId,
          resourceType: 'OrganizationMember',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return { lastSyncId: sync.id.toString(), success: true };
    },

    organizationSwitch: async (
      _parent: unknown,
      { organizationId }: { organizationId: string },
      ctx: GraphQLContext,
    ) => {
      // `requireUserId`, not `requireAuth`: switching away is exactly what a
      // user whose current org went suspended (or who was removed from it)
      // needs to do, and those sessions carry a null `orgId`.
      requireUserId(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      // Before any lookup, so an SSO session cannot probe the user's other orgs.
      if (organizationId !== ctx.ssoOrgId) {
        refuseSsoSession(ctx);
      }

      // Membership is re-read here rather than trusted from the client. This
      // is the whole authorization for the mutation — without it, any
      // authenticated user could mint a session for an arbitrary org id.
      const membership = await ctx.services.user.findUsableMembership(
        ctx.userId,
        organizationId,
        ctx,
      );
      if (!membership) {
        const gate = await ctx.services.user.findSsoGate(ctx.userId, organizationId);
        if (gate) {
          throw new GraphQLError('This workspace requires single sign-on', {
            extensions: { code: 'FORBIDDEN', reason: 'SSO_REQUIRED', urlKey: gate.urlKey },
          });
        }
        throw new GraphQLError('Organization not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      return enterOrganization(ctx, membership.organization);
    },

    /**
     * Rename the workspace, change its URL key, or set its logo.
     *
     * This did not exist: `logoUrl` was a column with a reader and no writer,
     * and an owner could not rename their own workspace from the app at all.
     */
    organizationUpdate: async (
      _parent: unknown,
      { input }: { input: { logoUrl?: string | null; name?: string; urlKey?: string } },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);
      const previous = await ctx.prisma.organization.findUnique({
        select: { logoUrl: true, name: true, urlKey: true },
        where: { id: ctx.orgId },
      });
      // An uploaded file becomes readable by members once it is the logo, so
      // only the caller's own logo upload may be named.
      if (
        input.logoUrl &&
        input.logoUrl !== previous?.logoUrl &&
        !(await ctx.services.file.canUseAsLogo(input.logoUrl, ctx.userId))
      ) {
        throw new GraphQLError('Logo must be an image you uploaded as a logo', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      let organization: Organization;
      try {
        organization = await ctx.services.organization.update(ctx.orgId, input);
      } catch (err) {
        // Every shape failure here is caller input, so they all map to the
        // same code. Without the name and logo cases a too-long name reached
        // Prisma and surfaced as INTERNAL_SERVER_ERROR (P2000).
        if (
          err instanceof InvalidUrlKeyError ||
          err instanceof UrlKeyTakenError ||
          err instanceof InvalidOrganizationNameError ||
          err instanceof InvalidLogoUrlError
        ) {
          throw new GraphQLError(err.message, { extensions: { code: 'BAD_USER_INPUT' } });
        }
        throw err;
      }
      // Organization is part of the synced dataset, so a rename reaches every
      // open client without a refresh.
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Organization',
        organization.id,
        organization,
      );
      const changes: Record<string, unknown> = {};
      for (const field of ['logoUrl', 'name', 'urlKey'] as const) {
        const from = previous?.[field] ?? null;
        const to = organization[field] ?? null;
        if (from !== to) {
          changes[field] = { from, to };
        }
      }
      if (Object.keys(changes).length > 0) {
        audit(ctx, 'organization.updated', 'Organization', organization.id, changes);
      }
      if (previous?.logoUrl && previous.logoUrl !== organization.logoUrl) {
        await ctx.services.file.discardLogo(previous.logoUrl);
      }
      return { lastSyncId: sync.id.toString(), organization, success: true };
    },
  },
  Organization: {
    // Surface the per-org plan-tier caps read-only to any org member.
    //
    // These were `max*` columns on the parent row; they are now registry knobs
    // resolved through the config chain, so the SDL shape is unchanged but the
    // value can come from the org's own row or fall through to the
    // platform-wide default. `ConfigService` loads the whole scope once and
    // memoises it, so the five reads here are one query at most.
    planLimits: async (org: Organization, _args: unknown, ctx: GraphQLContext) => {
      const ids = { orgId: org.id };
      const [
        maxCustomFieldsPerTeam,
        maxCustomFieldsPerOrg,
        maxLabelGroupChildren,
        maxInitiativeDepth,
        maxExportRows,
      ] = await Promise.all([
        ctx.config.getInt('limits.maxCustomFieldsPerTeam', ids),
        ctx.config.getInt('limits.maxCustomFieldsPerOrg', ids),
        ctx.config.getInt('limits.maxLabelGroupChildren', ids),
        ctx.config.getInt('limits.maxInitiativeDepth', ids),
        ctx.config.getInt('limits.maxExportRows', ids),
      ]);
      return {
        maxCustomFieldsPerOrg,
        maxCustomFieldsPerTeam,
        maxExportRows,
        maxInitiativeDepth,
        maxLabelGroupChildren,
      };
    },
  },
  OrganizationInvite: {
    // Teams that still exist; the rest are skipped on acceptance too.
    teams: async (invite: OrganizationInvite, _args: unknown, ctx: GraphQLContext) => {
      const teams = await Promise.all(invite.teamIds.map(id => ctx.loaders.team.load(id)));
      return teams.filter(team => team && !team.archivedAt);
    },
  },

  Query: {
    organization: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      // Resolved from the session's org, not from "the user's first
      // membership" — those coincide only for single-org accounts. With
      // several memberships the old lookup returned the oldest one, so a
      // user working in their second workspace saw their first workspace's
      // name, url key, and feature flags on the settings page.
      const org = await ctx.prisma.organization.findUnique({ where: { id: ctx.orgId } });
      if (!org) {
        throw new GraphQLError('Organization not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return org;
    },

    organizationInvites: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      // Pending invitations expose the email addresses an org has reached out
      // to, so they are admin-only rather than visible to every member.
      requireOrgRole(ctx, ['owner', 'admin']);
      return ctx.services.organizationInvite.listPending(ctx.orgId);
    },

    viewerOrganizations: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      // See the schema doc: deliberately reachable without an active org.
      requireUserId(ctx);
      const all = await ctx.services.user.listOrganizationsForUser(ctx.userId);
      // Where else a person works is not the vouching org's business, nor an
      // API key's: one minted from an SSO session carries no mark of it.
      const bound = boundOrgId(ctx);
      const rows = bound ? all.filter(r => r.organization.id === bound) : all;
      return rows.map(({ organization, role }) => ({
        current: organization.id === ctx.orgId,
        id: organization.id,
        logoUrl: organization.logoUrl,
        name: organization.name,
        role,
        urlKey: organization.urlKey,
      }));
    },
  },

  ViewerOrganization: {
    sessionBound: (_org: unknown, _args: unknown, ctx: GraphQLContext) => Boolean(ctx.ssoOrgId),
  },
};
