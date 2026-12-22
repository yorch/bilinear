import { GraphQLError } from 'graphql';
import type { User } from '../../../generated/prisma';
import { createCalendarFeedToken, feedTokenOrgId } from '../../lib/calendar-feed-token';
import { env } from '../../lib/env';
import {
  boundOrgId,
  refuseImpersonation,
  requireAuth,
  requireSessionAuth,
  requireUserId,
} from '../../middleware/auth';
import { USER_SYNC_OMIT } from '../../services/sync.service';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';

function buildCalendarFeedUrl(token: string | null, appUrl: string): string | null {
  if (!token) {
    return null;
  }
  return `${appUrl}/api/cycles/feed/${token}.ics`;
}

/**
 * A person's name, avatar, email switch and calendar feed are shared by every workspace they
 * belong to, so a credential that is only good for one org may touch them only
 * while there is no other org to affect.
 */
async function refuseIfReachesOtherOrgs(ctx: GraphQLContext, userId: string): Promise<void> {
  const orgId = boundOrgId(ctx);
  if (orgId && (await ctx.services.user.belongsToOtherOrg(userId, orgId))) {
    throw new GraphQLError(
      'This setting is shared with your other workspaces. Sign in with email to change it.',
      { extensions: { code: 'FORBIDDEN', reason: 'SSO_BOUND' } },
    );
  }
}

export const userResolvers = {
  Mutation: {
    apiTokenCreate: async (
      _parent: unknown,
      {
        label,
        scopes,
        expiresInDays,
      }: { label: string; scopes?: string[]; expiresInDays?: number },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      // Block during impersonation: an admin acting as another user must not
      // be able to mint a long-lived personal API key for that user, which
      // would outlive the 30-min impersonation token and grant persistent,
      // unaudited access as the target.
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      try {
        // Bind the key to the org this session is currently in. For a
        // multi-org account that's the only defensible choice — a key is
        // created from a specific workspace's settings page, and inferring
        // the org later (as API-key auth used to) picked the wrong one.
        const result = await ctx.services.auth.createApiToken(ctx.userId, ctx.orgId, label, {
          expiresInDays,
          scopes,
        });
        // Never the key itself or its hash.
        audit(ctx, 'api_key.created', 'ApiKey', result.token.id, {
          expiresAt: result.token.expiresAt,
          name: result.token.label,
          scopes: result.token.scopes,
        });
        return { plaintext: result.plaintext, success: true, token: result.token };
      } catch (err) {
        throw new GraphQLError((err as Error).message, {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
    },

    apiTokenRevoke: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      requireSessionAuth(ctx);
      const key = await ctx.prisma.authToken.findFirst({
        select: { label: true },
        where: {
          id,
          organizationId: ctx.orgId,
          revokedAt: null,
          type: 'api_key',
          userId: ctx.userId,
        },
      });
      await ctx.services.auth.revokeApiToken(ctx.userId, ctx.orgId, id);
      if (key) {
        audit(ctx, 'api_key.revoked', 'ApiKey', id, { name: key.label });
      }
      return { success: true };
    },

    userCalendarFeedTokenRotate: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      if (ctx.ssoOrgId) {
        // Replacing a feed that covers other workspaces would silently break it.
        const current = await ctx.services.user.findById(ctx.userId);
        const existing = current?.calendarFeedToken;
        if (existing && feedTokenOrgId(existing) !== ctx.ssoOrgId) {
          await refuseIfReachesOtherOrgs(ctx, ctx.userId);
        }
      }
      const token = createCalendarFeedToken(ctx.ssoOrgId ?? null);
      const user = await ctx.prisma.user.update({
        data: { calendarFeedToken: token },
        where: { id: ctx.userId },
      });
      return { success: true, user };
    },

    userUpdateAccent: async (
      _parent: unknown,
      { accent }: { accent: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      try {
        const user = await ctx.services.user.updateAccent(ctx.userId, accent);
        return { success: true, user };
      } catch (err) {
        if ((err as Error).name === 'InvalidAccentError') {
          throw new GraphQLError((err as Error).message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },

    userUpdateLocale: async (
      _parent: unknown,
      { locale }: { locale: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      try {
        const user = await ctx.services.user.updateLocale(ctx.userId, locale);
        return { success: true, user };
      } catch (err) {
        if ((err as Error).name === 'InvalidLocaleError') {
          throw new GraphQLError((err as Error).message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },

    userUpdateNotificationPreferences: async (
      _parent: unknown,
      { emailNotificationsEnabled }: { emailNotificationsEnabled: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await refuseIfReachesOtherOrgs(ctx, ctx.userId);
      const user = await ctx.prisma.user.update({
        data: { emailNotificationsEnabled },
        where: { id: ctx.userId },
      });
      return { success: true, user };
    },

    userUpdateProfile: async (
      _parent: unknown,
      { input }: { input: { avatarUrl?: string | null; name?: string | null } },
      ctx: GraphQLContext,
    ) => {
      // Org-less on purpose: onboarding offers the name step before the first
      // workspace exists, when the session has a user but no org.
      requireUserId(ctx);
      const userId = ctx.userId;
      await refuseIfReachesOtherOrgs(ctx, userId);
      const memberships = await ctx.services.user.listOrganizationsForUser(userId);
      // The update and every workspace's SyncAction commit together: a person
      // is visible in each workspace they belong to, so a partial fan-out
      // would leave some of them showing the old name until something else
      // re-touched the row. Publishing waits for the commit (no phantoms).
      let result: {
        changed: boolean;
        recorded: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>>[];
        user: User;
      };
      try {
        result = await ctx.prisma.$transaction(async tx => {
          const { changed, user: updated } = await ctx.services.user.updateProfile(
            userId,
            input,
            tx as never,
          );
          if (!changed) {
            return { changed, recorded: [], user: updated };
          }
          // Sensitive columns omitted, as in bootstrap.
          const user = await tx.user.findUnique({ omit: USER_SYNC_OMIT, where: { id: userId } });
          if (!user) {
            throw new GraphQLError('User not found', { extensions: { code: 'NOT_FOUND' } });
          }
          const recorded = [];
          for (const { organization } of memberships) {
            recorded.push(
              await ctx.services.sync.recordSyncAction(
                tx,
                organization.id,
                'U',
                'User',
                user.id,
                user,
              ),
            );
          }
          return { changed, recorded, user: updated };
        });
      } catch (err) {
        if ((err as Error).name === 'InvalidProfileError') {
          throw new GraphQLError((err as Error).message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
      for (const action of result.recorded) {
        ctx.services.sync.publish(action);
      }
      // The current org's id is the one handed back for the client's sync fence.
      const own = result.recorded.find(a => a.organizationId === ctx.orgId);
      return { lastSyncId: own ? own.id.toString() : null, success: true, user: result.user };
    },
  },

  Query: {
    apiTokens: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return ctx.services.auth.listApiTokens(ctx.userId, ctx.orgId);
    },

    viewer: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const user = await ctx.services.user.findById(ctx.userId);
      if (!user) {
        throw new GraphQLError('User not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await ctx.services.user.updateLastSeen(ctx.userId, user.lastSeen);
      return user;
    },
  },

  User: {
    avatarBackgroundColor: (user: User) => user.avatarBgColor,
    calendarFeedUrl: (user: User, _args: unknown, ctx: GraphQLContext) => {
      if (user.id !== ctx.userId || ctx.impersonatorId) {
        return null;
      }
      // The URL is a standing credential: an org-bound session only gets one
      // that covers its own org.
      const orgId = boundOrgId(ctx);
      if (orgId && user.calendarFeedToken && feedTokenOrgId(user.calendarFeedToken) !== orgId) {
        return null;
      }
      return buildCalendarFeedUrl(user.calendarFeedToken ?? null, env.APP_URL);
    },
    emailNotificationsEnabled: (user: User) => user.emailNotificationsEnabled,
    isMe: (user: User, _args: unknown, ctx: GraphQLContext) => user.id === ctx.userId,
    // Only reveal the platform-admin flag for the viewer's own record — one
    // user must not be able to enumerate who the platform operators are. The
    // console's cross-tenant queries expose the full roster to admins only.
    isPlatformAdmin: (user: User, _args: unknown, ctx: GraphQLContext) =>
      user.id === ctx.userId ? user.isPlatformAdmin : false,
  },
};
