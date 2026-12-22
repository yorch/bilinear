import { GraphQLError } from 'graphql';
import { logger } from '../../lib/logger';
import {
  getGuestTeamIds,
  requireAuth,
  requireIssueAccessNotGuestOrOwn,
  requireTeamMemberNotGuest,
} from '../../middleware/auth';
import { checkFixedWindow } from '../../middleware/rate-limit';
import {
  DuplicateSourceNotFoundError,
  DuplicateSuggestionService,
} from '../../services/duplicate-suggestion.service';
import type { IssueActivityCreateInput } from '../../services/issue-activity.service';
import type { GraphQLContext } from '../context';
import { mapServiceError } from '../types/errors';

/** Duplicate-suggestion lookups allowed per user per minute (a held J/K ≈ 30/s is capped client-side). */
export const DUPLICATE_SUGGESTION_RATE_LIMIT = 90;

const TRIAGE_ERROR_MAP = {
  BAD_USER_INPUT: [
    'TriageNotEnabledError',
    'TriageNotInQueueError',
    'TriageMissingTargetStateError',
    'TriageDuplicateSelfError',
    'TriageCrossOrgError',
    'TriageSnoozeInvalidDateError',
    'TriageInvalidTargetStateError',
    'TriageInvalidAssigneeError',
    'TriageInvalidCycleError',
    'TriageNotRevertableError',
  ],
  NOT_FOUND: ['TriageIssueNotFoundError'],
} as const;

/** `extensions.reason` for "someone else already decided this issue". */
export const TRIAGE_STALE_REASON = 'TRIAGE_STALE';

/**
 * Like `mapServiceError`, but a lost race (the issue already left the queue, or
 * can no longer be reverted) keeps `BAD_USER_INPUT` and adds
 * `extensions.reason = TRIAGE_STALE`. The client must tell "someone else
 * handled this" (drop the row, do NOT roll back to the stale state) from every
 * other BAD_USER_INPUT (the issue is still in the queue; roll back).
 */
function mapTriageError(err: unknown): never {
  const name = (err as { name?: string }).name;
  if (name === 'TriageNotInQueueError' || name === 'TriageNotRevertableError') {
    throw new GraphQLError((err as Error).message, {
      extensions: { code: 'BAD_USER_INPUT', reason: TRIAGE_STALE_REASON },
    });
  }
  return mapServiceError(err, TRIAGE_ERROR_MAP);
}

/**
 * Compute the IssueActivity rows that should be written for a triage
 * transition. The activity rows mirror what `issueUpdate` writes for the
 * same fields (stateId, assigneeId, etc.) so the timeline shows the
 * same shape regardless of which mutation drove the change.
 *
 * Returned to the resolver so it can persist activities BEFORE creating
 * the SyncAction — that ordering means a partial failure leaves us with
 * either "no activities + no broadcast" (we'll catch up on next bootstrap)
 * or "activities + broadcast", but never "broadcast without an activity
 * trail", which would be a confusing audit gap for users.
 */
function computeTriageActivities(
  userId: string,
  before: { stateId: string; assigneeId: string | null; priority: number; cycleId: string | null },
  after: {
    id: string;
    stateId: string;
    assigneeId: string | null;
    priority: number;
    cycleId: string | null;
  },
): IssueActivityCreateInput[] {
  const activities: IssueActivityCreateInput[] = [];
  const fields: Array<keyof typeof before> = ['stateId', 'assigneeId', 'priority', 'cycleId'];
  for (const field of fields) {
    const oldVal = before[field];
    const newVal = after[field];
    if (oldVal !== newVal) {
      activities.push({
        actorId: userId,
        field,
        issueId: after.id,
        newValue: newVal == null ? undefined : String(newVal),
        oldValue: oldVal == null ? undefined : String(oldVal),
      });
    }
  }
  return activities;
}

async function recordTriageSideEffects(
  ctx: GraphQLContext & { orgId: string; userId: string },
  before: { stateId: string; assigneeId: string | null; priority: number; cycleId: string | null },
  after: {
    id: string;
    stateId: string;
    assigneeId: string | null;
    priority: number;
    cycleId: string | null;
    teamId: string;
  },
) {
  const activities = computeTriageActivities(ctx.userId, before, after);
  if (activities.length > 0) {
    await ctx.services.issueActivity.createMany(activities);
  }
  void ctx.services.webhook
    .dispatchEvent(ctx.orgId, 'issue.updated', after, after.teamId)
    .catch(err => logger.error({ err }, 'webhook dispatch failed: issue.updated'));
}

export const triageResolvers = {
  Mutation: {
    issueTriageAccept: async (
      _parent: unknown,
      {
        issueId,
        input,
      }: {
        issueId: string;
        input: {
          assigneeId?: string | null;
          cycleId?: string | null;
          priority?: number;
          stateId: string;
        };
      },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, issue.teamId, ctx.userId, ctx.orgId);

      try {
        const updated = await ctx.services.triage.accept(issueId, input);
        // Write activity rows BEFORE the SyncAction so a partial failure
        // can't broadcast a state change with no audit trail.
        await recordTriageSideEffects(ctx, issue, updated);
        if (updated.assigneeId && updated.assigneeId !== issue.assigneeId) {
          const assigneeId = updated.assigneeId;
          void ctx.services.notification
            .autoSubscribe(assigneeId, issueId)
            .catch(err => logger.error({ err }, 'Failed to auto-subscribe issue assignee'));
          void ctx.services.notification
            .createForIssueAssignment(ctx.orgId, issueId, assigneeId, ctx.userId)
            .catch(err => logger.error({ err }, 'Failed to create issue assignment notification'));
        }
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Issue',
          issueId,
          updated,
        );
        return { issue: updated, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        mapTriageError(err);
      }
    },

    issueTriageDecline: async (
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
      await requireTeamMemberNotGuest(ctx.prisma, issue.teamId, ctx.userId, ctx.orgId);

      try {
        const updated = await ctx.services.triage.decline(issueId);
        await recordTriageSideEffects(ctx, issue, updated);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Issue',
          issueId,
          updated,
        );
        return { issue: updated, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        mapTriageError(err);
      }
    },

    issueTriageMarkDuplicate: async (
      _parent: unknown,
      { issueId, canonicalIssueId }: { issueId: string; canonicalIssueId: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, issue.teamId, ctx.userId, ctx.orgId);

      // The canonical issue must also exist within the user's org and on a
      // team they're a member of — otherwise a member of team A could link
      // duplicates to a private team-B issue they shouldn't see.
      const canonical = await ctx.services.issue.findById(canonicalIssueId);
      if (!canonical || canonical.organizationId !== ctx.orgId) {
        throw new GraphQLError('Canonical issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      if (canonical.teamId !== issue.teamId) {
        await requireTeamMemberNotGuest(ctx.prisma, canonical.teamId, ctx.userId, ctx.orgId);
      }

      try {
        const { issue: updated, relation } = await ctx.services.triage.markDuplicate(
          issueId,
          canonicalIssueId,
        );
        // Activities first — see issueTriageAccept above.
        await recordTriageSideEffects(ctx, issue, updated);
        // Emit the new IssueRelation row (when one was created) so other
        // clients see the duplicate link without a full bootstrap. Skip
        // when the relation already existed — re-emitting a no-op row
        // would just generate sync churn.
        if (relation) {
          await ctx.services.sync.createSyncAction(
            ctx.orgId,
            'I',
            'IssueRelation',
            relation.id,
            relation,
          );
        }
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Issue',
          issueId,
          updated,
        );
        return { issue: updated, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        mapTriageError(err);
      }
    },

    issueTriageRevert: async (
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
      await requireTeamMemberNotGuest(ctx.prisma, issue.teamId, ctx.userId, ctx.orgId);

      try {
        const { issue: updated, removedRelationIds } = await ctx.services.triage.revert(issueId);
        await recordTriageSideEffects(ctx, issue, updated);
        for (const relationId of removedRelationIds) {
          await ctx.services.sync.createSyncAction(
            ctx.orgId,
            'D',
            'IssueRelation',
            relationId,
            null,
          );
        }
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Issue',
          issueId,
          updated,
        );
        return { issue: updated, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        mapTriageError(err);
      }
    },

    issueTriageSnooze: async (
      _parent: unknown,
      { issueId, until }: { issueId: string; until: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, issue.teamId, ctx.userId, ctx.orgId);

      try {
        const updated = await ctx.services.triage.snooze(issueId, new Date(until), ctx.userId);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Issue',
          issueId,
          updated,
        );
        // Snooze leaves stateId/assignee/priority/cycle alone, so the
        // side-effects helper would no-op on activity rows. Still fire
        // the webhook so subscribers see the snooze transition.
        void ctx.services.webhook
          .dispatchEvent(ctx.orgId, 'issue.updated', updated, updated.teamId)
          .catch(err => logger.error({ err }, 'webhook dispatch failed: issue.updated'));
        return { issue: updated, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        mapTriageError(err);
      }
    },
  },

  Query: {
    triageDuplicateSuggestions: async (
      _parent: unknown,
      { first, issueId }: { first?: number | null; issueId: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', { extensions: { code: 'NOT_FOUND' } });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, issue, ctx.userId, ctx.orgId);

      // The query runs on every focus change in the triage queue, so it carries
      // its own per-user budget on top of the global hourly limit.
      const limited = await checkFixedWindow(
        `rl:dup-suggest:${ctx.userId}`,
        DUPLICATE_SUGGESTION_RATE_LIMIT,
        60,
      );
      if (limited.exceeded) {
        throw new GraphQLError('Too many duplicate-suggestion requests. Try again shortly.', {
          extensions: { code: 'RATELIMITED' },
        });
      }

      // Same visibility scope as `searchIssues`: member teams only, guests
      // restricted to issues they created or are assigned to.
      const memberships = await ctx.prisma.teamMembership.findMany({
        select: { team: { select: { organizationId: true } }, teamId: true },
        where: { team: { organizationId: ctx.orgId }, userId: ctx.userId },
      });
      const memberTeamIds = memberships
        .filter(m => m.team.organizationId === ctx.orgId)
        .map(m => m.teamId);
      const guestTeamIds = await getGuestTeamIds(ctx.prisma, ctx.userId, ctx.orgId);

      try {
        return await new DuplicateSuggestionService(ctx.prisma).suggest(
          ctx.orgId,
          issueId,
          { guestTeamIds, memberTeamIds, userId: ctx.userId },
          first ?? undefined,
        );
      } catch (err) {
        if (err instanceof DuplicateSourceNotFoundError) {
          throw new GraphQLError('Issue not found', { extensions: { code: 'NOT_FOUND' } });
        }
        throw err;
      }
    },
    triageQueue: async (_parent: unknown, { teamId }: { teamId: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);

      const team = await ctx.services.team.findById(teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      return ctx.services.triage.getQueue(teamId);
    },

    triageQueueCount: async (
      _parent: unknown,
      { teamId }: { teamId: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);
      return ctx.services.triage.getQueueCount(teamId);
    },
  },
};
