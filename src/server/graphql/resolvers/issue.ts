import { GraphQLError } from 'graphql';
import type { Issue } from '../../../generated/prisma';
import { toDateOnly } from '../../lib/date-only';
import { isIssueVisible, isProjectVisible } from '../../lib/entity-visibility';
import { MAX_BULK_OPERATION } from '../../lib/limits';
import { childLogger } from '../../lib/logger';
import { mentionedUserIdsFromHtml } from '../../lib/rich-text';
import { UUID_RE } from '../../lib/uuid';
import {
  isTeamGuest,
  requireAuth,
  requireIssueAccessNotGuestOrOwn,
  requireTeamMemberNotGuest,
} from '../../middleware/auth';
import type { IssueCreateInput, IssueFilter, IssueUpdateInput } from '../../services/issue.service';
import {
  IssueBulkLimitExceededError,
  IssueInvalidReferenceError,
  IssueInvalidStateError,
  IssueNotFoundError,
  IssueStateRequiredError,
  IssueValidationError,
} from '../../services/issue.service';
import { applyIssueUpdate, runIssueUpdateEffects } from '../../services/issue-update';
import type { GraphQLContext } from '../context';
import { getRequestVisibility } from '../request-visibility';
import { requireIssueReader, requireTeamReader } from '../team-access';

const log = childLogger({ module: 'resolver/issue' });

/**
 * A parent link hands its reader the parent's row, so a caller may only link to
 * an issue they can see. An invisible parent gets the same answer as a missing
 * one, so the check cannot be used to probe for ids.
 */
async function requireVisibleParent(
  ctx: GraphQLContext & { orgId: string },
  parentId: string | null | undefined,
): Promise<void> {
  if (!parentId) {
    return;
  }
  const parent = await ctx.loaders.issueById.load(parentId);
  if (
    !parent ||
    parent.organizationId !== ctx.orgId ||
    !isIssueVisible(await getRequestVisibility(ctx), parent)
  ) {
    throw new GraphQLError(new IssueInvalidReferenceError('parentId').message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

/** The same for a project hidden behind private teams. */
async function requireVisibleProject(
  ctx: GraphQLContext,
  projectId: string | null | undefined,
): Promise<void> {
  if (projectId && !isProjectVisible(await getRequestVisibility(ctx), projectId)) {
    throw new GraphQLError(new IssueInvalidReferenceError('projectId').message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

/**
 * Maps the four issue-service "bad input" error classes to a BAD_USER_INPUT
 * GraphQLError, or returns null if `err` isn't one of them (so the caller
 * can fall through to its own NOT_FOUND / rethrow handling). Shared by
 * issueCreate/issueUpdate/issuesBulkUpdate so the three mutations can't
 * drift on which input errors get remapped — issueUpdate previously omitted
 * IssueStateRequiredError, which is really just another "no valid stateId
 * to write" input error and belongs in the same bucket as its siblings.
 */
function toIssueInputGraphQLError(err: unknown): GraphQLError | null {
  if (
    err instanceof IssueStateRequiredError ||
    err instanceof IssueInvalidStateError ||
    err instanceof IssueInvalidReferenceError ||
    err instanceof IssueValidationError
  ) {
    return new GraphQLError(err.message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  return null;
}

export const issueResolvers = {
  Issue: {
    assignee: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      if (!issue.assigneeId) {
        return null;
      }
      return ctx.loaders.user.load(issue.assigneeId);
    },

    children: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      // The base fetch (org/trashed-scoped, snooze-hidden rows excluded) is
      // batched via childrenByParentId. Visibility depends on the caller and on
      // each child's OWN team (a tree may span teams), so it is applied here.
      const rows = await ctx.loaders.childrenByParentId.load(issue.id);
      const vis = await getRequestVisibility(ctx);
      return rows.filter(row => isIssueVisible(vis, row));
    },

    creator: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      if (!issue.creatorId) {
        return null;
      }
      return ctx.loaders.user.load(issue.creatorId);
    },

    cycle: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      if (!issue.cycleId) {
        return null;
      }
      const cycle = await ctx.loaders.cycle.load(issue.cycleId);
      if (cycle && cycle.organizationId !== ctx.orgId) {
        return null;
      }
      return cycle;
    },

    dueDate: (issue: Issue) => (issue.dueDate ? toDateOnly(issue.dueDate) : null),

    labels: async (issue: Issue, _args: unknown, ctx: GraphQLContext) =>
      ctx.loaders.labelsByIssueId.load(issue.id),

    parent: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      if (!issue.parentId) {
        return null;
      }
      const parent = await ctx.loaders.issueById.load(issue.parentId);
      // Org scoping: mirror the cycle/project field resolvers immediately
      // below/above — a cross-org parentId (bad data, or a pre-fix write)
      // must never surface another org's issue here.
      if (!parent || parent.organizationId !== ctx.orgId) {
        return null;
      }
      // The parent may sit in a private team, or be work a guest cannot see.
      return isIssueVisible(await getRequestVisibility(ctx), parent) ? parent : null;
    },

    project: async (issue: Issue, _args: unknown, ctx: GraphQLContext) => {
      if (!issue.projectId) {
        return null;
      }
      const project = await ctx.loaders.project.load(issue.projectId);
      if (project?.organizationId !== ctx.orgId) {
        return null;
      }
      return isProjectVisible(await getRequestVisibility(ctx), project.id) ? project : null;
    },

    reactions: async (issue: Issue, _args: unknown, ctx: GraphQLContext) =>
      ctx.loaders.reactionsByIssueId.load(issue.id),

    startDate: (issue: Issue) => (issue.startDate ? toDateOnly(issue.startDate) : null),

    state: async (issue: Issue, _args: unknown, ctx: GraphQLContext) =>
      ctx.loaders.workflowState.load(issue.stateId),
    team: async (issue: Issue, _args: unknown, ctx: GraphQLContext) =>
      ctx.loaders.team.load(issue.teamId),
  },
  Mutation: {
    issueArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      // Record the SyncAction inside the archive transaction; publish after commit.
      let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      const issue = await ctx.services.issue.archive(id, async (tx, archived) => {
        issueSync = await ctx.services.sync.recordSyncAction(
          tx,
          ctx.orgId,
          'A',
          'Issue',
          id,
          archived,
        );
      });
      if (issueSync) {
        ctx.services.sync.publish(issueSync);
      }
      void ctx.services.webhook
        .dispatchEvent(ctx.orgId, 'issue.archived', issue, issue.teamId)
        .catch(err => log.error({ err }, 'webhook dispatch failed: issue.archived'));
      return { issue, lastSyncId: issueSync?.id.toString() ?? '0', success: true };
    },
    issueCreate: async (
      _parent: unknown,
      { input }: { input: IssueCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      // Guests must not author issues (write-path guest enforcement). Every
      // other issue write path uses a guest-blocking guard; issueCreate must
      // too, otherwise a guest can create issues (incl. sub-issues) on a team.
      await requireTeamMemberNotGuest(ctx.prisma, input.teamId, ctx.userId, ctx.orgId);

      // Idempotent replay: the client's TransactionQueue is at-least-once, so
      // a create it already delivered (response lost to a reload/disconnect)
      // arrives again with the same client-supplied id. Return the issue that
      // already exists rather than numbering a duplicate or re-firing the
      // webhooks/notifications. No new SyncAction — the original is already
      // in the stream.
      if (input.id) {
        const replayed = await ctx.services.issue.findOwnCreate(ctx.orgId, ctx.userId, input.id);
        if (replayed) {
          return { issue: replayed, lastSyncId: '0', success: true };
        }
      }

      await requireVisibleParent(ctx, input.parentId);
      await requireVisibleProject(ctx, input.projectId);

      try {
        // Record the SyncAction inside the create transaction so a crash can
        // never leave a persisted issue without its replication marker.
        let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
        const issue = await ctx.services.issue.create(
          ctx.orgId,
          ctx.userId,
          input,
          async (tx, created) => {
            issueSync = await ctx.services.sync.recordSyncAction(
              tx,
              ctx.orgId,
              'I',
              'Issue',
              created.id,
              created,
            );
          },
        );
        // Publish to Redis only after the transaction has committed.
        if (issueSync) {
          ctx.services.sync.publish(issueSync);
        }

        // Auto-subscribe creator and notify assignee (fire-and-forget — don't
        // block the response on notification delivery)
        void ctx.services.notification
          .autoSubscribe(ctx.userId, issue.id)
          .catch(err => log.error({ err }, 'Failed to auto-subscribe issue creator'));
        if (input.assigneeId && input.assigneeId !== ctx.userId) {
          void ctx.services.notification
            .autoSubscribe(input.assigneeId, issue.id)
            .catch(err => log.error({ err }, 'Failed to auto-subscribe issue assignee'));
          void ctx.services.notification
            .createForIssueAssignment(ctx.orgId, issue.id, input.assigneeId, ctx.userId)
            .catch(err => log.error({ err }, 'Failed to create issue assignment notification'));
        }
        const mentionedUserIds = mentionedUserIdsFromHtml(issue.description ?? '');
        if (mentionedUserIds.length > 0) {
          void ctx.services.notification
            .notifyDescriptionMentions({
              actorId: ctx.userId,
              description: issue.description ?? '',
              issue,
              mentionedUserIds,
              orgId: ctx.orgId,
              // The assignee has just been told about this issue.
              skipUserIds: issue.assigneeId ? [issue.assigneeId] : [],
            })
            .catch(err => log.error({ err }, 'Failed to create mention notifications'));
        }

        void ctx.services.webhook
          .dispatchEvent(ctx.orgId, 'issue.created', issue, issue.teamId)
          .catch(err => log.error({ err }, 'webhook dispatch failed: issue.created'));
        void ctx.services.automation
          .evaluateForIssue(ctx.orgId, { issue, type: 'issue_created' }, ctx.userId)
          .catch(err => log.error({ err }, 'automation evaluate failed: issue_created'));
        return { issue, lastSyncId: issueSync?.id.toString() ?? '0', success: true };
      } catch (err) {
        const mapped = toIssueInputGraphQLError(err);
        if (mapped) {
          throw mapped;
        }
        throw err;
      }
    },

    issueDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      // Record the 'D' SyncAction inside the delete transaction; publish after.
      let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      await ctx.services.issue.delete(id, async tx => {
        issueSync = await ctx.services.sync.recordSyncAction(tx, ctx.orgId, 'D', 'Issue', id, null);
      });
      if (issueSync) {
        ctx.services.sync.publish(issueSync);
      }
      void ctx.services.webhook
        .dispatchEvent(ctx.orgId, 'issue.deleted', { id, teamId: existing.teamId }, existing.teamId)
        .catch(err => log.error({ err }, 'webhook dispatch failed: issue.deleted'));
      // Fire-and-forget audit log — errors are non-fatal
      ctx.services.auditLog
        .log({
          action: 'issue.deleted',
          ipAddress: ctx.clientIp,
          orgId: ctx.orgId,
          resourceId: id,
          resourceType: 'Issue',
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));
      return { lastSyncId: issueSync?.id.toString() ?? '0', success: true };
    },

    issueReactionAdd: async (
      _parent: unknown,
      { issueId, emoji }: { issueId: string; emoji: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(issueId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      let reactionSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      const reaction = await ctx.services.issue
        .addReaction(issueId, ctx.userId, emoji, async (tx, created) => {
          reactionSync = await ctx.services.sync.recordSyncAction(
            tx,
            ctx.orgId,
            'I',
            'IssueReaction',
            created.id,
            created,
          );
        })
        .catch(err => {
          // An over-long emoji is the caller's mistake, not an internal error.
          throw toIssueInputGraphQLError(err) ?? err;
        });
      if (reactionSync) {
        ctx.services.sync.publish(reactionSync);
      }
      return { lastSyncId: reactionSync?.id.toString() ?? '0', reaction, success: true };
    },

    issueReactionRemove: async (
      _parent: unknown,
      { issueId, emoji }: { issueId: string; emoji: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(issueId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      try {
        let reactionSync:
          | Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>>
          | undefined;
        await ctx.services.issue.removeReaction(issueId, ctx.userId, emoji, async (tx, removed) => {
          reactionSync = await ctx.services.sync.recordSyncAction(
            tx,
            ctx.orgId,
            'D',
            'IssueReaction',
            removed.id,
            null,
          );
        });
        if (reactionSync) {
          ctx.services.sync.publish(reactionSync);
        }
        return { lastSyncId: reactionSync?.id.toString() ?? '0', success: true };
      } catch (err) {
        if ((err as Error).name === 'IssueReactionNotFoundError') {
          throw new GraphQLError('Reaction not found', {
            extensions: { code: 'NOT_FOUND' },
          });
        }
        throw err;
      }
    },

    issueSnooze: async (
      _parent: unknown,
      { id, until }: { id: string; until: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const parsed = new Date(until);
      if (Number.isNaN(parsed.getTime())) {
        throw new GraphQLError('until must be a valid ISO timestamp', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      if (parsed.getTime() <= Date.now()) {
        throw new GraphQLError('Snooze deadline must be in the future', {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }
      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      const issue = await ctx.services.issue.snooze(id, ctx.userId, parsed, async (tx, snoozed) => {
        issueSync = await ctx.services.sync.recordSyncAction(
          tx,
          ctx.orgId,
          'U',
          'Issue',
          id,
          snoozed,
        );
      });
      if (issueSync) {
        ctx.services.sync.publish(issueSync);
      }
      return { issue, lastSyncId: issueSync?.id.toString() ?? '0', success: true };
    },

    issuesBulkUpdate: async (
      _parent: unknown,
      { ids, input }: { ids: string[]; input: IssueUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      if (ids.length === 0) {
        return {
          issues: [],
          lastSyncId: await ctx.services.sync.getLastSyncId(ctx.orgId),
          success: true,
        };
      }

      // Before any read: the service enforces the same cap, but only after the
      // pre-flight below has already loaded every row the caller listed.
      if (ids.length > MAX_BULK_OPERATION) {
        throw new GraphQLError(new IssueBulkLimitExceededError().message, {
          extensions: { code: 'BAD_USER_INPUT' },
        });
      }

      // Pre-flight: every issue must belong to this org, and the caller
      // must be a member of every distinct team. One findMany + a Set walk
      // is cheaper than re-checking on each id.
      const issues = await ctx.services.issue.findByIdsInOrg(ids, ctx.orgId);
      if (issues.length !== ids.length) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      // Per-issue access check: every team is verified AND a guest is
      // gated to issues they created or are assigned to. Done in-memory
      // off two preloads (one membership query, one role query) instead
      // of per-row — the naive form was 2 × N DB round-trips, which on
      // a 200-issue batch becomes 400 sequential queries on the request
      // path.
      const teamIds = Array.from(new Set(issues.map(i => i.teamId)));
      const [memberships, roleRows] = await Promise.all([
        ctx.prisma.teamMembership.findMany({
          select: { team: { select: { organizationId: true } }, teamId: true },
          where: { teamId: { in: teamIds }, userId: ctx.userId },
        }),
        ctx.prisma.teamMemberRole.findMany({
          select: { role: true, teamId: true },
          where: { teamId: { in: teamIds }, userId: ctx.userId },
        }),
      ]);
      const memberTeamIds = new Set(
        memberships.filter(m => m.team.organizationId === ctx.orgId).map(m => m.teamId),
      );
      const guestTeamIds = new Set(roleRows.filter(r => r.role === 'guest').map(r => r.teamId));
      for (const issue of issues) {
        if (!memberTeamIds.has(issue.teamId)) {
          throw new GraphQLError('Not a member of this team', {
            extensions: { code: 'FORBIDDEN' },
          });
        }
        if (
          guestTeamIds.has(issue.teamId) &&
          issue.creatorId !== ctx.userId &&
          issue.assigneeId !== ctx.userId
        ) {
          throw new GraphQLError('Guests can only modify issues they created or are assigned to', {
            extensions: { code: 'FORBIDDEN' },
          });
        }
      }

      await requireVisibleParent(ctx, input.parentId);
      await requireVisibleProject(ctx, input.projectId);

      // Record one SyncAction per row INSIDE the bulk transaction so the
      // markers can't survive a rollback of the batch; publish after commit.
      type RecordedSync = Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>>;
      const recordedSyncs: RecordedSync[] = [];
      let result: Awaited<ReturnType<typeof ctx.services.issue.bulkUpdate>>;
      try {
        result = await ctx.services.issue.bulkUpdate(ctx.orgId, ids, input, async (tx, rows) => {
          for (const row of rows) {
            recordedSyncs.push(
              await ctx.services.sync.recordSyncAction(tx, ctx.orgId, 'U', 'Issue', row.id, row),
            );
          }
        });
      } catch (err) {
        if (err instanceof IssueBulkLimitExceededError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'BAD_USER_INPUT' },
          });
        }
        const mapped = toIssueInputGraphQLError(err);
        if (mapped) {
          throw mapped;
        }
        if (err instanceof IssueNotFoundError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'NOT_FOUND' },
          });
        }
        throw err;
      }

      // Publish the recorded SyncActions (already committed) in input order, then
      // give each row the same history, notifications, webhooks and automation
      // triggers a single update gets.
      for (const sync of recordedSyncs) {
        ctx.services.sync.publish(sync);
      }
      const lastSyncId =
        recordedSyncs.at(-1)?.id.toString() ?? (await ctx.services.sync.getLastSyncId(ctx.orgId));
      await runIssueUpdateEffects(ctx.services, {
        actorId: ctx.userId,
        changes: result.changes,
        orgId: ctx.orgId,
      });

      // Fire-and-forget audit log — errors are non-fatal
      ctx.services.auditLog
        .log({
          action: 'issue.bulk_updated',
          ipAddress: ctx.clientIp,
          metadata: { count: result.issues.length, ids },
          orgId: ctx.orgId,
          userId: ctx.userId,
        })
        .catch(err => log.warn({ err }, 'audit log failed'));

      return { issues: result.issues, lastSyncId, success: true };
    },

    issueUnarchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      const issue = await ctx.services.issue.unarchive(id, async (tx, unarchived) => {
        issueSync = await ctx.services.sync.recordSyncAction(
          tx,
          ctx.orgId,
          'U',
          'Issue',
          id,
          unarchived,
        );
      });
      if (issueSync) {
        ctx.services.sync.publish(issueSync);
      }
      return { issue, lastSyncId: issueSync?.id.toString() ?? '0', success: true };
    },

    issueUnsnooze: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);

      let issueSync: Awaited<ReturnType<typeof ctx.services.sync.recordSyncAction>> | undefined;
      const issue = await ctx.services.issue.unsnooze(id, async (tx, unsnoozed) => {
        issueSync = await ctx.services.sync.recordSyncAction(
          tx,
          ctx.orgId,
          'U',
          'Issue',
          id,
          unsnoozed,
        );
      });
      if (issueSync) {
        ctx.services.sync.publish(issueSync);
      }
      return { issue, lastSyncId: issueSync?.id.toString() ?? '0', success: true };
    },

    issueUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: IssueUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const existing = await ctx.services.issue.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireIssueAccessNotGuestOrOwn(ctx.prisma, existing, ctx.userId, ctx.orgId);
      // Moving to another team writes into that team, so the caller needs the
      // same standing there that issueCreate demands.
      if (input.teamId && input.teamId !== existing.teamId) {
        await requireTeamMemberNotGuest(ctx.prisma, input.teamId, ctx.userId, ctx.orgId);
      }

      if (input.parentId !== existing.parentId) {
        await requireVisibleParent(ctx, input.parentId);
      }
      if (input.projectId !== existing.projectId) {
        await requireVisibleProject(ctx, input.projectId);
      }

      try {
        const { droppedLabelNames, issue, syncActions } = await applyIssueUpdate(ctx.services, {
          actorId: ctx.userId,
          // Re-run the access checks against the row as locked inside the
          // transaction: a concurrent team move may have changed `teamId`
          // since the pre-read above, and the earlier verdict was about the
          // OLD team.
          authorize: async current => {
            if (
              current.teamId === existing.teamId &&
              current.creatorId === existing.creatorId &&
              current.assigneeId === existing.assigneeId
            ) {
              return;
            }
            await requireIssueAccessNotGuestOrOwn(ctx.prisma, current, ctx.userId, ctx.orgId);
            if (input.teamId && input.teamId !== current.teamId) {
              await requireTeamMemberNotGuest(ctx.prisma, input.teamId, ctx.userId, ctx.orgId);
            }
          },
          input,
          issueId: id,
          orgId: ctx.orgId,
        });
        return {
          droppedLabelNames,
          issue,
          lastSyncId: syncActions[0]?.id.toString() ?? '0',
          success: true,
        };
      } catch (err) {
        const mapped = toIssueInputGraphQLError(err);
        if (mapped) {
          throw mapped;
        }
        if (err instanceof IssueNotFoundError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'NOT_FOUND' },
          });
        }
        throw err;
      }
    },
  },

  Query: {
    issue: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      // The argument is a UUID from in-app links, but notification emails and
      // typed-in URLs carry the human identifier (`ENG-1`). Passing an
      // identifier to `findUnique` used to reach Postgres as a uuid cast
      // error, which surfaced as "Internal server error" on the issue page.
      // Identifier lookups are org-scoped and cover the previous-identifier
      // history, so a link minted before a team was re-keyed still resolves.
      const issue = UUID_RE.test(id)
        ? await ctx.services.issue.findById(id)
        : await ctx.services.issue.findByIdentifier(ctx.orgId, id.toUpperCase());
      // Identifiers are countable (`SEC-1`, `SEC-2`, …), so an issue the caller
      // may not see has to read exactly like one that does not exist.
      if (
        !issue ||
        issue.organizationId !== ctx.orgId ||
        !isIssueVisible(await getRequestVisibility(ctx), issue)
      ) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      // Guest visibility: fetching by id must apply the same "own work
      // only" restriction as the top-level `issues` query and every other
      // per-issue mutation — a plain requireTeamMember let a guest read
      // any issue on their team by id.
      await requireIssueReader(ctx, issue);
      return issue;
    },

    issues: async (
      _parent: unknown,
      args: {
        filter?: IssueFilter;
        first?: number;
        after?: string;
        last?: number;
        before?: string;
        includeArchived?: boolean;
      },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const { filter = {}, first, after, last, before, includeArchived = false } = args;

      if (!filter.teamId) {
        throw new GraphQLError(
          'filter.teamId is required — queries must be scoped to a specific team',
          { extensions: { code: 'BAD_USER_INPUT' } },
        );
      }
      await requireTeamReader(ctx, filter.teamId);

      // Guest visibility: a guest sees only issues they created or are
      // assigned to. Member/admin/owner roles see everything. Applied as
      // a filter override so we still benefit from the team's other
      // narrowing (state, priority, etc).
      const guest = await isTeamGuest(ctx.prisma, filter.teamId, ctx.userId, ctx.orgId);
      const effectiveFilter: IssueFilter & { guestUserId?: string } = guest
        ? { ...filter, guestUserId: ctx.userId }
        : filter;

      const page = await ctx.services.issue.findMany(
        ctx.orgId,
        effectiveFilter,
        { after, before, first, last },
        includeArchived,
      );

      const edges = page.nodes.map(node => ({
        cursor: node.id,
        node,
      }));

      return {
        edges,
        nodes: page.nodes,
        pageInfo: page.pageInfo,
        totalCount: page.totalCount,
      };
    },
  },
};
