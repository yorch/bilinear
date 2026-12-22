import { GraphQLError } from 'graphql';
import type { SamlConfiguration } from '../../../generated/prisma';
import {
  refuseImpersonation,
  requireAuth,
  requireOrgAdmin,
  requireOrgRole,
  requireSessionAuth,
} from '../../middleware/auth';
import {
  idpCertificateExpiry,
  type SamlConfigInput,
  SamlInvalidConfigError,
} from '../../services/saml.service';
import type { GraphQLContext } from '../context';
import { mapServiceError } from '../types/errors';

const SAML_ERROR_MAP = {
  BAD_USER_INPUT: ['SamlParseError', 'SamlNotConfiguredError', 'SamlNotEnabledError'],
} as const;

/**
 * Owners only. The identity provider decides who a sign-in is, so whoever can
 * point it somewhere else can sign in as anyone in the workspace, owners
 * included. Admins may read the configuration.
 */
function requireSamlOwner(
  ctx: GraphQLContext,
): asserts ctx is GraphQLContext & { orgId: string; userId: string } {
  requireAuth(ctx);
  requireOrgRole(ctx, ['owner']);
  refuseImpersonation(ctx);
  requireSessionAuth(ctx);
}

export const samlResolvers = {
  Mutation: {
    samlConfigurationDelete: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireSamlOwner(ctx);
      try {
        await ctx.services.saml.deleteConfig(ctx.orgId);
        void ctx.services.auditLog.log({
          action: 'saml.disabled',
          orgId: ctx.orgId,
          userId: ctx.userId,
        });
        return { success: true };
      } catch (err) {
        mapServiceError(err, SAML_ERROR_MAP);
      }
    },

    samlConfigurationSave: async (
      _parent: unknown,
      { input }: { input: SamlConfigInput },
      ctx: GraphQLContext,
    ) => {
      requireSamlOwner(ctx);
      try {
        const configuration = await ctx.services.saml.saveConfig(ctx.orgId, ctx.userId, input);
        void ctx.services.auditLog.log({
          action: input.enabled ? 'saml.enabled' : 'saml.configured',
          metadata: { idpEntityId: input.idpEntityId, ssoEnforced: input.ssoEnforced },
          orgId: ctx.orgId,
          userId: ctx.userId,
        });
        return { configuration, success: true };
      } catch (err) {
        if (err instanceof SamlInvalidConfigError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'BAD_USER_INPUT', reason: err.reason },
          });
        }
        mapServiceError(err, SAML_ERROR_MAP);
      }
    },
  },

  Query: {
    samlConfiguration: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      return ctx.services.saml.getConfig(ctx.orgId);
    },
  },

  SamlConfiguration: {
    idpCertExpiresAt: (config: SamlConfiguration) => idpCertificateExpiry(config.idpCert),
  },
};
