import { GraphQLError } from 'graphql';
import { refuseImpersonation, requireOrgAdmin, requireSessionAuth } from '../../middleware/auth';
import type { GraphQLContext } from '../context';
import { mapServiceError } from '../types/errors';

const SCIM_ERROR_MAP = {
  NOT_FOUND: ['ScimTokenNotFoundError'],
} as const;

export const scimResolvers = {
  Mutation: {
    scimTokenCreate: async (
      _parent: unknown,
      { label }: { label: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      refuseImpersonation(ctx);
      requireSessionAuth(ctx);
      if (!label.trim()) {
        throw new GraphQLError('Label is required', { extensions: { code: 'BAD_USER_INPUT' } });
      }
      try {
        const result = await ctx.services.scim.createToken(ctx.orgId, ctx.userId, label.trim());
        const token = await ctx.prisma.scimToken.findUnique({
          select: { createdAt: true, id: true, label: true, lastUsedAt: true },
          where: { id: result.id },
        });
        void ctx.services.auditLog.log({
          action: 'scim.token_created',
          metadata: { label: label.trim(), tokenId: result.id },
          orgId: ctx.orgId,
          userId: ctx.userId,
        });
        return { plaintext: result.plaintext, success: true, token };
      } catch (err) {
        mapServiceError(err, SCIM_ERROR_MAP);
      }
    },

    scimTokenRevoke: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      requireSessionAuth(ctx);
      try {
        await ctx.services.scim.revokeToken(id, ctx.orgId);
        void ctx.services.auditLog.log({
          action: 'scim.token_revoked',
          metadata: { tokenId: id },
          orgId: ctx.orgId,
          userId: ctx.userId,
        });
        return { success: true };
      } catch (err) {
        mapServiceError(err, SCIM_ERROR_MAP);
      }
    },
  },

  Query: {
    scimTokens: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      return ctx.services.scim.listTokens(ctx.orgId);
    },
  },
};
