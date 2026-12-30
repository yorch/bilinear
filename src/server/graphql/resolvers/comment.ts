import { GraphQLError } from 'graphql';
import type { Comment, CommentReaction } from '../../../generated/prisma';
import { logger } from '../../lib/logger';
import { requireAuth, requireIssueAccessNotGuestOrOwn } from '../../middleware/auth';
import type { CommentCreateInput, CommentUpdateInput } from '../../services/comment.service';
import { announceComment, notifyMentioned } from '../../services/comment-effects';
import type { GraphQLContext } from '../context';
import { requireIssueReader } from '../team-access';

/** Verifies org + team access for a comment via CommentService.findAccessTarget,
 *  then applies the issue's own access rule: a guest only reaches comments on
 *  issues they created or are assigned to. Must be called after requireAuth(ctx)
 *  so ctx.userId and ctx.orgId are non-null. */
async function requireCommentAccess(
  ctx: GraphQLContext & { userId: string; orgId: string },
  commentId: string,
  access: 'read' | 'write' = 'write',
): Promise<{ issueId: string; teamId: string }> {
  const target = await ctx.services.comment.findAccessTarget(commentId, ctx.orgId);
  if (!target) {
    throw new GraphQLError('Comment not found', {
      extensions: { code: 'NOT_FOUND' },
    });
  }
  if (access === 'read') {
    await requireIssueReader(ctx, target);
  } else {
    await requireIssueAccessNotGuestOrOwn(ctx.prisma, target, ctx.userId, ctx.orgId);
  }
  return { issueId: target.issueId, teamId: target.teamId };
}

function handleCommentError(err: unknown): never {
  const error = err as Error;
  if (error.name === 'CommentNotFoundError' || error.name === 'CommentReactionNotFoundError') {
    throw new GraphQLError(error.message, {
      extensions: { code: 'NOT_FOUND' },
    });
  }
  if (error.name === 'CommentForbiddenError') {
    throw new GraphQLError(error.message, {
      extensions: { code: 'FORBIDDEN' },
    });
  }
  if (error.name === 'CommentValidationError') {
    throw new GraphQLError(error.message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  throw err;
}

type CommentWithRelations = Comment & {
  author: unknown;
  reactions: unknown[];
  replies: unknown[];
  resolvedBy: unknown;
};

export const commentResolvers = {
  Comment: {
    // `author` is `User!`, so a row whose relation was not hydrated would null
    // the comment and cascade up through the non-null `replies`/`comments`
    // lists to `data: null`. Nesting is now capped at one level so every row
    // `COMMENT_INCLUDE` returns carries an author, but fall back to a batched
    // lookup rather than trusting that — rows created before the cap existed
    // can still be deeper.
    author: (comment: CommentWithRelations, _args: unknown, ctx: GraphQLContext) =>
      comment.author ?? ctx.loaders.user.load(comment.authorId),
    parent: async (comment: Comment, _args: unknown, ctx: GraphQLContext) => {
      if (!comment.parentId) {
        return null;
      }
      return ctx.services.comment.findById(comment.parentId);
    },
    reactions: (comment: CommentWithRelations) => comment.reactions ?? [],
    replies: (comment: CommentWithRelations) => comment.replies ?? [],
    replyCount: (comment: CommentWithRelations) => (comment.replies as unknown[])?.length ?? 0,
    resolvedBy: (comment: CommentWithRelations) => comment.resolvedBy ?? null,
  },
  CommentReaction: {
    user: (reaction: CommentReaction & { user: unknown }) => reaction.user,
  },
  Mutation: {
    commentCreate: async (
      _parent: unknown,
      { input }: { input: CommentCreateInput },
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

      let comment: Awaited<ReturnType<typeof ctx.services.comment.create>>;
      try {
        comment = await ctx.services.comment.create(ctx.userId, input);
      } catch (err) {
        handleCommentError(err);
      }
      const sync = await announceComment(ctx.services, {
        comment,
        orgId: ctx.orgId,
        teamId: issue.teamId,
      });
      void ctx.services.automation
        .evaluateForIssue(
          ctx.orgId,
          { commentId: comment.id, issue, type: 'comment_created' },
          ctx.userId,
        )
        .catch(err => logger.error({ err }, 'automation evaluate failed: comment_created'));

      return { comment, lastSyncId: sync.id.toString(), success: true };
    },
    commentDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireCommentAccess(ctx, id);
      try {
        await ctx.services.comment.delete(id, ctx.userId);
        const sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'D', 'Comment', id, null);
        return { lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
    commentReactionAdd: async (
      _parent: unknown,
      { commentId, emoji }: { commentId: string; emoji: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const { issueId } = await requireCommentAccess(ctx, commentId);
      try {
        const reaction = await ctx.services.comment.addReaction(commentId, ctx.userId, emoji);
        // A reaction row only names its comment; `issueId` is what lets the sync
        // filter tie it to the issue's visibility (it would otherwise reach every
        // member, whatever team the comment is in).
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'I',
          'CommentReaction',
          reaction.id,
          { ...reaction, issueId },
        );
        return { lastSyncId: sync.id.toString(), reaction, success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
    commentReactionRemove: async (
      _parent: unknown,
      { commentId, emoji }: { commentId: string; emoji: string },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await requireCommentAccess(ctx, commentId);
      try {
        const result = await ctx.services.comment.removeReaction(commentId, ctx.userId, emoji);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'D',
          'CommentReaction',
          result.id,
          null,
        );
        return { lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
    commentResolve: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireCommentAccess(ctx, id);
      try {
        const comment = await ctx.services.comment.resolve(id, ctx.userId);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Comment',
          comment.id,
          comment,
        );
        void ctx.services.issueActivity
          .create({
            actorId: ctx.userId,
            field: 'commentResolved',
            issueId: comment.issueId,
            newValue: id,
          })
          // History is best-effort: the comment is already resolved and synced.
          .catch(err => logger.warn({ err }, 'activity write failed: commentResolved'));
        return { comment, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
    commentUnresolve: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireCommentAccess(ctx, id);
      try {
        const comment = await ctx.services.comment.unresolve(id);
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Comment',
          comment.id,
          comment,
        );
        void ctx.services.issueActivity
          .create({
            actorId: ctx.userId,
            field: 'commentUnresolved',
            issueId: comment.issueId,
            oldValue: id,
          })
          .catch(err => logger.warn({ err }, 'activity write failed: commentUnresolved'));
        return { comment, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
    commentUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: CommentUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const { teamId } = await requireCommentAccess(ctx, id);
      try {
        const { comment, newlyMentionedUserIds } = await ctx.services.comment.update(
          id,
          ctx.userId,
          input,
        );
        const sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Comment',
          comment.id,
          comment,
        );
        void notifyMentioned(ctx.services, {
          comment,
          mentionedUserIds: newlyMentionedUserIds,
          orgId: ctx.orgId,
        });
        void ctx.services.webhook
          .dispatchEvent(ctx.orgId, 'comment.updated', comment, teamId)
          .catch(err => logger.error({ err }, 'webhook dispatch failed: comment.updated'));
        return { comment, lastSyncId: sync.id.toString(), success: true };
      } catch (err) {
        handleCommentError(err);
      }
    },
  },
  Query: {
    comment: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      await requireCommentAccess(ctx, id, 'read');
      return ctx.services.comment.findById(id);
    },
    comments: async (
      _parent: unknown,
      { issueId, includeArchived }: { issueId: string; includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const issue = await ctx.services.issue.findById(issueId);
      if (!issue || issue.organizationId !== ctx.orgId) {
        throw new GraphQLError('Issue not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      // Guest visibility: a plain requireTeamMember let a guest read
      // comments on ANY issue on their team by id — the same gap as the
      // top-level `issue` query. Guests may only read comments on issues
      // they created or are assigned to.
      await requireIssueReader(ctx, issue);
      return ctx.services.comment.findByIssueId(issueId, includeArchived ?? false);
    },
  },
};
