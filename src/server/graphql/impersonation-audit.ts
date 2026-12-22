import type { ApolloServerPlugin } from '@apollo/server';
import type { DocumentNode, SelectionSetNode } from 'graphql';
import { childLogger } from '../lib/logger';
import type { GraphQLContext } from './context';

const log = childLogger({ module: 'impersonation-audit' });

/** Names of the mutation fields an operation runs, looking through fragments. */
export function mutationFieldNames(document: DocumentNode, selectionSet: SelectionSetNode) {
  const names = new Set<string>();
  const seen = new Set<string>();
  const visit = (set: SelectionSetNode) => {
    for (const node of set.selections) {
      if (node.kind === 'Field') {
        names.add(node.name.value);
      } else if (node.kind === 'InlineFragment') {
        visit(node.selectionSet);
      } else if (!seen.has(node.name.value)) {
        seen.add(node.name.value);
        const fragment = document.definitions.find(
          d => d.kind === 'FragmentDefinition' && d.name.value === node.name.value,
        );
        if (fragment?.kind === 'FragmentDefinition') {
          visit(fragment.selectionSet);
        }
      }
    }
  };
  visit(selectionSet);
  return [...names];
}

/**
 * Records every mutation a platform admin runs while impersonating someone, in
 * the platform log and in the workspace's own, naming both people. Resolvers
 * see only the impersonated user, so this is where the admin's identity is
 * still known for all of them.
 *
 * Field names only: variables carry the workspace's content and its secrets.
 */
export const impersonationAuditPlugin: ApolloServerPlugin<GraphQLContext> = {
  async requestDidStart() {
    return {
      async willSendResponse({ contextValue: ctx, document, errors, operation }) {
        const { impersonatorId, orgId, userId } = ctx;
        if (!impersonatorId || !document || operation?.operation !== 'mutation') {
          return;
        }
        const metadata: Record<string, unknown> = {
          operations: mutationFieldNames(document, operation.selectionSet),
          orgId,
        };
        if (errors?.length) {
          metadata.failed = true;
        }
        const admin = await ctx.services.user.findById(impersonatorId).catch((err: unknown) => {
          log.error({ err }, 'could not look up the impersonating admin');
          return null;
        });
        await Promise.all([
          ctx.services.platformAdmin.recordAudit({
            action: 'impersonation.action',
            actorId: impersonatorId,
            ipAddress: ctx.clientIp,
            metadata,
            targetId: userId ?? null,
            targetType: 'User',
          }),
          orgId
            ? ctx.services.auditLog.log({
                action: 'impersonation.action',
                ipAddress: ctx.clientIp,
                metadata: {
                  ...metadata,
                  impersonatorId,
                  impersonatorName: admin?.displayName ?? null,
                },
                orgId,
                resourceId: userId ?? null,
                resourceType: 'User',
                userId: userId ?? null,
              })
            : null,
        ]);
      },
    };
  },
};
