import { GraphQLError } from 'graphql';
import type { IssueRelation } from '../../../generated/prisma';
import { visibleEntityIds } from '../../lib/entity-visibility';
import { logger } from '../../lib/logger';
import { requireAuth, requireIssueAccessNotGuestOrOwn } from '../../middleware/auth';
import type { IssueChange } from '../../services/issue.service';
import type { IssueRelationCreateInput } from '../../services/issue-relation.service';
import { runIssueUpdateEffects } from '../../services/issue-update';
import type { SyncActionRow } from '../../services/sync.service';
import type { GraphQLContext } from '../context';
import { getRequestVisibility } from '../request-visibility';
import { requireIssueReader } from '../team-access';

export const issueRelationResolvers = {
  IssueRelation: {
    issue: async (relation: IssueRelation, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.issue.findById(relation.issueId),
    relatedIssue: async (relation: IssueRelation, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.issue.findById(relation.relatedIssueId),
  },
  Mutation: {
    issueRelationCreate: async (
      _parent: unknown,
      { input }: { input: IssueRelationCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const issue = await ctx.services.issue.findById(input.issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, issue, ctx.userId, ctx.orgId);
      const relatedIssue = await ctx.services.issue.findById(input.relatedIssueId);
      if (!relatedIssue || relatedIssue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Related issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, relatedIssue, ctx.userId, ctx.orgId);
      try {
        const { canceledIssue, canceledIssueOldStateId, inverse, relation } =
          await ctx.services.issueRelation.create(input);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'I',
          'IssueRelation',
          relation.id,
          relation,
        );
        if (inverse) {
          await ctx.services.sync.createSyncAction(
            ctx.orgId,
            'I',
            'IssueRelation',
            inverse.id,
            inverse,
          );
        }
        // Duplicate auto-cancel: the service moved the duplicate to a canceled
        // state itself, so it is owed everything a normal state change gets.
        if (canceledIssue && canceledIssueOldStateId) {
          await ctx.services.sync.createSyncAction(
            ctx.orgId,
            'U',
            'Issue',
            canceledIssue.id,
            canceledIssue,
          );
          const changes: IssueChange[] = [
            {
              after: canceledIssue,
              before: {
                ...canceledIssue,
                canceledAt: null,
                labelAssignments: [],
                stateId: canceledIssueOldStateId,
              },
            },
          ];
          // Trigger the autoCloseParentIssues / autoCloseChildIssues cascade that
          // the service's direct tx.issue.update bypassed. We call IssueService.update
          // with the same stateId so only the cascade runs (state itself is a no-op).
          //
          // The relation + cancel are already committed in the service tx by this
          // point, so a failure here must NOT surface as a mutation error (the
          // client would see failure for an operation that actually succeeded).
          // The parent/child auto-close is a recoverable downstream effect — log
          // and continue; a later state touch on the cascade target re-triggers it.
          // (Full single-transaction atomicity is tracked in REVIEW_BACKLOG §1.1.)
          try {
            const recorded: SyncActionRow[] = [];
            const { changes: cascade } = await ctx.services.issue.update(
              canceledIssue.id,
              { stateId: canceledIssue.stateId },
              async (tx, { cascaded }) => {
                for (const row of cascaded) {
                  recorded.push(
                    await ctx.services.sync.recordSyncAction(
                      tx,
                      ctx.orgId,
                      'U',
                      'Issue',
                      row.id,
                      row,
                    ),
                  );
                }
              },
            );
            for (const action of recorded) {
              ctx.services.sync.publish(action);
            }
            changes.push(...cascade.filter(c => c.after.id !== canceledIssue.id));
          } catch (cascadeErr) {
            logger.error(
              { canceledIssueId: canceledIssue.id, err: cascadeErr },
              'Duplicate-cancel auto-close cascade failed after relation committed',
            );
          }
          await runIssueUpdateEffects(ctx.services, {
            actorId: ctx.userId,
            changes,
            orgId: ctx.orgId,
          });
        }
        return {
          issueRelation: relation,
          lastSyncId: sync.id.toString(),
          success: true,
        };
      } catch (err) {
        const error = err as Error;
        if (error.name === 'IssueRelationAlreadyExistsError') {
          throw new GraphQLError(error.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        if (error.name === 'IssueRelationCircularError') {
          throw new GraphQLError(error.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        throw err;
      }
    },
    issueRelationDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const relation = await ctx.services.issueRelation.findById(id);
      if (!relation) {
        throw new GraphQLError('Issue relation not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const issue = await ctx.services.issue.findById(relation.issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue relation not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, issue, ctx.userId, ctx.orgId);
      const { removedIds } = await ctx.services.issueRelation.delete(id);
      let lastSyncId = '0';
      for (const removedId of removedIds) {
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'D',
          'IssueRelation',
          removedId,
          null,
        );
        lastSyncId = sync.id.toString();
      }
      return { lastSyncId, success: true };
    },
  },
  Query: {
    issueRelations: async (
      _parent: unknown,
      { issueId }: { issueId: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueReader(ctx, issue);
      const relations = await ctx.services.issueRelation.findByIssueId(issueId);
      // A relation can point at an issue in a private team (or, for a guest,
      // someone else's work) — `relatedIssue { title }` would leak it.
      const otherIds = relations.map(r => (r.issueId === issueId ? r.relatedIssueId : r.issueId));
      const vis = await getRequestVisibility(ctx);
      const visible = await visibleEntityIds(ctx.prisma, vis, ctx.orgId, 'Issue', otherIds);
      return relations.filter(r =>
        visible.has(r.issueId === issueId ? r.relatedIssueId : r.issueId),
      );
    },
  },
};
