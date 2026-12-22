import { isDeepStrictEqual } from 'node:util';
import { GraphQLError } from 'graphql';
import { requireAuth, requireOrgAdmin, requireOrgRole } from '../../middleware/auth';
import {
  ACTION_TYPES,
  AutomationInvalidConfigError,
  AutomationRuleNotFoundError,
  type RuleCreateInput,
  type RuleUpdateInput,
  TRIGGER_TYPES,
} from '../../services/automation.service';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';

function mapError(err: unknown): never {
  if (err instanceof AutomationRuleNotFoundError) {
    throw new GraphQLError(err.message, { extensions: { code: 'NOT_FOUND' } });
  }
  if (err instanceof AutomationInvalidConfigError) {
    throw new GraphQLError(err.message, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  throw err as Error;
}

/**
 * AutomationRule lives only in the admin settings page, which fetches rules
 * via gql on every mount. No client store, Dexie table, or sync-manager case
 * exists for the model; emitting SyncActions would broadcast a payload every
 * connected client silently ignores. Mutations return a placeholder lastSyncId
 * — the payload contract still matches `{ success, rule, lastSyncId }`, and
 * any concurrent real SyncAction continues to advance the actual watermark.
 */
const PLACEHOLDER_LAST_SYNC_ID = '0';

export const automationResolvers = {
  Mutation: {
    automationRuleArchive: async (_p: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);
      try {
        const rule = await ctx.services.automation.archive(id, ctx.orgId);
        audit(ctx, 'automation.deleted', 'AutomationRule', rule.id, { name: rule.name });
        return { lastSyncId: PLACEHOLDER_LAST_SYNC_ID, rule, success: true };
      } catch (err) {
        mapError(err);
      }
    },
    automationRuleCreate: async (
      _p: unknown,
      { input }: { input: Omit<RuleCreateInput, 'organizationId'> },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);
      try {
        const rule = await ctx.services.automation.create({
          ...input,
          createdById: ctx.userId,
          organizationId: ctx.orgId,
        });
        audit(ctx, 'automation.created', 'AutomationRule', rule.id, { name: rule.name });
        return { lastSyncId: PLACEHOLDER_LAST_SYNC_ID, rule, success: true };
      } catch (err) {
        mapError(err);
      }
    },
    automationRuleUpdate: async (
      _p: unknown,
      { id, input }: { id: string; input: RuleUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      requireOrgRole(ctx, ['owner', 'admin']);
      try {
        const before = await ctx.services.automation.findById(id, ctx.orgId);
        const rule = await ctx.services.automation.update(id, ctx.orgId, input, ctx.userId);
        // The form sends every field, so compare rather than list what was sent.
        const changed = (
          Object.keys(input) as Array<keyof RuleUpdateInput & keyof typeof rule>
        ).filter(field => !isDeepStrictEqual(before?.[field], rule[field]));
        const toggled = changed.length === 1 && changed[0] === 'enabled';
        audit(
          ctx,
          toggled
            ? rule.enabled
              ? 'automation.enabled'
              : 'automation.disabled'
            : 'automation.updated',
          'AutomationRule',
          rule.id,
          { changed, name: rule.name },
        );
        return { lastSyncId: PLACEHOLDER_LAST_SYNC_ID, rule, success: true };
      } catch (err) {
        mapError(err);
      }
    },
  },
  Query: {
    automationActionTypes: () => [...ACTION_TYPES],
    automationRule: async (_p: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      const rule = await ctx.services.automation.findById(id, ctx.orgId);
      if (!rule) {
        throw new GraphQLError('Automation rule not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return rule;
    },
    automationRules: async (_p: unknown, _args: unknown, ctx: GraphQLContext) => {
      // Rules carry their comment text and are managed by admins only.
      requireOrgAdmin(ctx);
      return ctx.services.automation.listByOrg(ctx.orgId);
    },
    automationTriggerTypes: () => [...TRIGGER_TYPES],
  },
};
