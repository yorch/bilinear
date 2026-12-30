import { GraphQLError } from 'graphql';
import type { Webhook } from '../../../generated/prisma';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from '../../lib/limits';
import { childLogger } from '../../lib/logger';
import { clampLimit } from '../../lib/pagination';
import {
  isOrgAdmin,
  refuseImpersonation,
  requireOrgAdmin,
  requireSessionAuth,
} from '../../middleware/auth';
import { checkFixedWindow } from '../../middleware/rate-limit';
import type { AuditAction } from '../../services/audit-log.service';
import {
  WEBHOOK_EVENTS,
  type WebhookCreateInput,
  type WebhookUpdateInput,
} from '../../services/webhook.service';
import type { GraphQLContext } from '../context';
import { mapServiceError } from '../types/errors';

const log = childLogger({ module: 'resolver/webhook' });

/**
 * A test ping makes the server open an outbound connection and wait for it, so
 * it is rate limited per webhook (a stuck endpoint cannot be hammered) and per
 * user (cycling through hooks cannot be used to fan out). Fixed 1-minute window.
 */
export const WEBHOOK_TEST_LIMIT_PER_HOOK = 5;
export const WEBHOOK_TEST_LIMIT_PER_USER = 15;
const WEBHOOK_TEST_WINDOW_SECONDS = 60;

const WEBHOOK_ERROR_MAP = {
  BAD_USER_INPUT: [
    'WebhookInvalidUrlError',
    'WebhookPrivateUrlError',
    'WebhookInvalidEventError',
    'WebhookNoEventsError',
    'WebhookInvalidNameError',
    'WebhookInvalidTeamError',
    'WebhookTestUnavailableError',
  ],
  NOT_FOUND: ['WebhookNotFoundError'],
} as const;

/**
 * Machine-readable `extensions.reason` for the BAD_USER_INPUT webhook errors the
 * UI wants to word specifically. The SSRF rejection in particular used to be
 * indistinguishable from any other bad input, so the client could only show a
 * generic "failed" toast.
 */
const WEBHOOK_ERROR_REASONS: Record<string, string> = {
  WebhookInvalidUrlError: 'INVALID_URL',
  WebhookPrivateUrlError: 'PRIVATE_URL',
};

function mapWebhookError(err: unknown): never {
  const name = (err as { name?: string }).name;
  const reason = name ? WEBHOOK_ERROR_REASONS[name] : undefined;
  if (reason) {
    throw new GraphQLError((err as Error).message, {
      extensions: { code: 'BAD_USER_INPUT', reason },
    });
  }
  return mapServiceError(err, WEBHOOK_ERROR_MAP);
}

/**
 * Fire-and-forget audit entry for a webhook change. Deliberately records only
 * the name and non-sensitive facts — never the signing secret, and not the URL
 * (receiver URLs commonly embed tokens).
 */
function auditWebhook(
  ctx: GraphQLContext & { orgId: string; userId: string },
  action: AuditAction,
  webhook: { id: string; name: string },
  extra: Record<string, unknown> = {},
): void {
  ctx.services.auditLog
    .log({
      action,
      ipAddress: ctx.clientIp,
      metadata: { name: webhook.name, ...extra },
      orgId: ctx.orgId,
      resourceId: webhook.id,
      resourceType: 'Webhook',
      userId: ctx.userId,
    })
    .catch(err => log.warn({ err }, 'audit log failed'));
}

export const webhookResolvers = {
  Mutation: {
    webhookArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      try {
        const webhook = await ctx.services.webhook.archive(ctx.orgId, id);
        auditWebhook(ctx, 'webhook.archived', webhook);
        return { success: true, webhook };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookCreate: async (
      _parent: unknown,
      { input }: { input: WebhookCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      refuseImpersonation(ctx);
      // No requireSessionAuth: API keys managing webhooks is a deliberate, owner-approved exception.
      try {
        const webhook = await ctx.services.webhook.create(ctx.orgId, ctx.userId, input);
        auditWebhook(ctx, 'webhook.created', webhook, { events: webhook.events });
        return { success: true, webhook };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      try {
        const deleted = await ctx.services.webhook.delete(ctx.orgId, id);
        auditWebhook(ctx, 'webhook.deleted', deleted);
        return { success: true };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookRedeliver: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      // Shares the test-event allowance: both send on demand.
      const { exceeded } = await checkFixedWindow(
        `rl:webhook-test:user:${ctx.userId}`,
        WEBHOOK_TEST_LIMIT_PER_USER,
        WEBHOOK_TEST_WINDOW_SECONDS,
      );
      if (exceeded) {
        throw new GraphQLError('Too many test events. Wait a minute and try again.', {
          extensions: { code: 'RATELIMITED' },
        });
      }
      try {
        const delivery = await ctx.services.webhook.redeliver(ctx.orgId, id);
        const webhook = await ctx.services.webhook.findById(ctx.orgId, delivery.webhookId);
        auditWebhook(
          ctx,
          'webhook.redelivered',
          { id: delivery.webhookId, name: webhook?.name ?? '' },
          { event: delivery.event, status: delivery.status },
        );
        return { delivery, success: delivery.status === 'success' };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookRotateSecret: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      refuseImpersonation(ctx);
      // The new secret is returned in the response; an API key must not mint one.
      requireSessionAuth(ctx);
      try {
        const webhook = await ctx.services.webhook.rotateSecret(ctx.orgId, id);
        auditWebhook(ctx, 'webhook.secret_rotated', webhook);
        return { success: true, webhook };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookTest: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      const [byHook, byUser] = await Promise.all([
        checkFixedWindow(
          `rl:webhook-test:hook:${id}`,
          WEBHOOK_TEST_LIMIT_PER_HOOK,
          WEBHOOK_TEST_WINDOW_SECONDS,
        ),
        checkFixedWindow(
          `rl:webhook-test:user:${ctx.userId}`,
          WEBHOOK_TEST_LIMIT_PER_USER,
          WEBHOOK_TEST_WINDOW_SECONDS,
        ),
      ]);
      if (byHook.exceeded || byUser.exceeded) {
        throw new GraphQLError('Too many test events. Wait a minute and try again.', {
          extensions: { code: 'RATELIMITED' },
        });
      }
      try {
        const delivery = await ctx.services.webhook.sendTest(ctx.orgId, id);
        auditWebhook(
          ctx,
          'webhook.tested',
          { id, name: (await ctx.services.webhook.findById(ctx.orgId, id))?.name ?? '' },
          { status: delivery.status },
        );
        return { delivery, success: delivery.status === 'success' };
      } catch (err) {
        mapWebhookError(err);
      }
    },

    webhookUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: WebhookUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      refuseImpersonation(ctx);
      // No requireSessionAuth: API keys managing webhooks is a deliberate, owner-approved exception.
      try {
        const webhook = await ctx.services.webhook.update(ctx.orgId, id, input);
        auditWebhook(ctx, 'webhook.updated', webhook, {
          changed: Object.keys(input).filter(
            k => (input as Record<string, unknown>)[k] !== undefined,
          ),
        });
        return { success: true, webhook };
      } catch (err) {
        mapWebhookError(err);
      }
    },
  },

  Query: {
    webhook: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgAdmin(ctx);
      const webhook = await ctx.services.webhook.findById(ctx.orgId, id);
      if (!webhook) {
        throw new GraphQLError('Webhook not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return webhook;
    },

    webhookDeliveries: async (
      _parent: unknown,
      { webhookId, limit }: { webhookId: string; limit?: number },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      const webhook = await ctx.services.webhook.findById(ctx.orgId, webhookId);
      if (!webhook) {
        throw new GraphQLError('Webhook not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return ctx.services.webhook.listDeliveries(
        ctx.orgId,
        webhookId,
        clampLimit(limit, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT),
      );
    },

    // Admin-gated to match the rest of the webhook surface — the event
    // list isn't sensitive but consistency keeps role-checks predictable.
    webhookEvents: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      await requireOrgAdmin(ctx);
      return [...WEBHOOK_EVENTS];
    },

    webhooks: async (
      _parent: unknown,
      { includeArchived }: { includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);
      return ctx.services.webhook.findByOrgId(ctx.orgId, includeArchived ?? false);
    },
  },
  // Defense in depth: even though every webhook entry-point requires admin,
  // we re-check on the secret field so a future resolver/loader walking
  // through a Webhook (e.g. an audit log target) can't accidentally leak
  // it to a non-admin caller. Returning null (instead of throwing) keeps
  // the parent query renderable.
  Webhook: {
    signingSecret: async (webhook: Webhook, _args: unknown, ctx: GraphQLContext) => {
      if (!ctx.userId || !ctx.orgId || webhook.organizationId !== ctx.orgId) {
        return null;
      }
      if (!isOrgAdmin(ctx)) {
        return null;
      }
      return webhook.signingSecret;
    },
  },
};
