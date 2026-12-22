import { GraphQLError } from 'graphql';
import type { WorkflowState } from '../../../generated/prisma';
import { logger } from '../../lib/logger';
import { requireAuth } from '../../middleware/auth';
import type { SyncActionRow } from '../../services/sync.service';
import type {
  WorkflowStateCreateInput,
  WorkflowStateUpdateInput,
} from '../../services/workflow-state.service';
import type { GraphQLContext } from '../context';
import { requireTeamConfigAccess } from '../team-access';

async function loadState(ctx: GraphQLContext, id: string): Promise<WorkflowState> {
  const state = await ctx.services.workflowState.findById(id);
  if (!state) {
    throw new GraphQLError('Workflow state not found', { extensions: { code: 'NOT_FOUND' } });
  }
  return state;
}

const INPUT_ERRORS = new Set([
  'InvalidStateTypeError',
  'LastRequiredStateError',
  'WorkflowStateHasIssuesError',
  'WorkflowStateInUseError',
  'WorkflowStateMoveTargetError',
  'WorkflowStateNameTakenError',
]);

function handleStateError(err: unknown): never {
  const error = err as Error;
  if (INPUT_ERRORS.has(error.name)) {
    throw new GraphQLError(error.message, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  throw err;
}

export const workflowStateResolvers = {
  Mutation: {
    workflowStateArchive: async (
      _parent: unknown,
      { id, moveToStateId }: { id: string; moveToStateId?: string | null },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const orgId = ctx.orgId;
      const existing = await loadState(ctx, id);
      await requireTeamConfigAccess(ctx, existing.teamId);

      const syncs: SyncActionRow[] = [];
      try {
        const { movedIssues, state } = await ctx.services.workflowState.archive(existing, {
          actorId: ctx.userId,
          moveToStateId,
          record: async (tx, written) => {
            const { sync } = ctx.services;
            if ('issues' in written) {
              syncs.push(
                ...(await sync.recordSyncActions(tx, orgId, 'U', 'Issue', written.issues)),
              );
            } else {
              syncs.push(
                await sync.recordSyncAction(tx, orgId, 'A', 'WorkflowState', id, written.state),
              );
            }
          },
        });
        for (const sync of syncs) {
          ctx.services.sync.publish(sync);
        }
        // Webhook subscribers mirror issues, so they must hear about each one.
        // Nobody is notified and no automation runs: this is one person tidying
        // the workflow, not news about every issue in it.
        if (movedIssues.length > 0) {
          void ctx.services.webhook
            .dispatchEvents(
              orgId,
              'issue.updated',
              movedIssues.map(issue => ({ data: issue, teamId: issue.teamId })),
            )
            .catch(err => logger.error({ err }, 'webhook dispatch failed: issue.updated'));
        }
        return {
          lastSyncId: syncs.at(-1)?.id.toString() ?? '0',
          success: true,
          workflowState: state,
        };
      } catch (err) {
        handleStateError(err);
      }
    },

    workflowStateCreate: async (
      _parent: unknown,
      { input }: { input: WorkflowStateCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await requireTeamConfigAccess(ctx, input.teamId);

      try {
        const workflowState = await ctx.services.workflowState.create(input);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'I',
          'WorkflowState',
          workflowState.id,
          workflowState,
        );
        return { lastSyncId: sync.id.toString(), success: true, workflowState };
      } catch (err) {
        handleStateError(err);
      }
    },

    workflowStateUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: WorkflowStateUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const existing = await loadState(ctx, id);
      await requireTeamConfigAccess(ctx, existing.teamId);

      let workflowState: WorkflowState;
      try {
        workflowState = await ctx.services.workflowState.update(id, input);
      } catch (err) {
        handleStateError(err);
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'WorkflowState',
        id,
        workflowState,
      );
      return { lastSyncId: sync.id.toString(), success: true, workflowState };
    },
  },

  Query: {
    workflowStateUsage: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const state = await loadState(ctx, id);
      await requireTeamConfigAccess(ctx, state.teamId);
      return ctx.services.workflowState.usage(id);
    },
  },

  WorkflowState: {
    team: async (state: WorkflowState, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.team.findById(state.teamId),
  },
};
