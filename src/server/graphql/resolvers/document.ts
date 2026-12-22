import { GraphQLError } from 'graphql';
import type { Document } from '../../../generated/prisma';
import { childLogger } from '../../lib/logger';
import { mentionedUserIdsFromHtml, newlyMentionedUserIds } from '../../lib/rich-text';
import { requireAuth, requireTeamMemberNotGuest } from '../../middleware/auth';
import type {
  DocumentCreateInput,
  DocumentScope,
  DocumentUpdateInput,
} from '../../services/document.service';
import {
  DocumentForbiddenError,
  DocumentInvalidParentError,
  DocumentNotFoundError,
  DocumentValidationError,
} from '../../services/document.service';
import type { GraphQLContext } from '../context';
import { getRequestVisibility } from '../request-visibility';

const log = childLogger({ module: 'document-resolver' });

type AuthedContext = GraphQLContext & { orgId: string; userId: string };

/** Fire-and-forget: tell the people a save newly @mentions. */
function notifyMentioned(ctx: AuthedContext, document: Document, mentionedUserIds: string[]): void {
  if (mentionedUserIds.length > 0) {
    void ctx.services.notification
      .notifyDocumentMentions({
        actorId: ctx.userId,
        document,
        mentionedUserIds,
        orgId: ctx.orgId,
      })
      .catch(err => log.error({ err }, 'Failed to create document mention notifications'));
  }
}

/** The caller's document visibility: their org minus the teams and projects hidden from them. */
async function documentScope(ctx: AuthedContext): Promise<DocumentScope> {
  const { hiddenProjectIds, hiddenTeamIds } = await getRequestVisibility(ctx);
  return { hiddenProjectIds, hiddenTeamIds, orgId: ctx.orgId };
}

/** A workspace guest puts away only what they wrote; everyone else may tidy up. */
function requireArchiveAccess(ctx: AuthedContext, document: Document): void {
  if (ctx.orgRole === 'guest' && document.creatorId !== ctx.userId) {
    throw new GraphQLError('Guests can only archive their own documents', {
      extensions: { code: 'FORBIDDEN' },
    });
  }
}

/** Service errors -> GraphQLError with `extensions.code`; anything else rethrows. */
function mapDocumentError(err: unknown): never {
  if (err instanceof DocumentNotFoundError) {
    throw new GraphQLError('Document not found', { extensions: { code: 'NOT_FOUND' } });
  }
  if (err instanceof DocumentInvalidParentError || err instanceof DocumentValidationError) {
    throw new GraphQLError(err.message, { extensions: { code: 'BAD_USER_INPUT' } });
  }
  if (err instanceof DocumentForbiddenError) {
    throw new GraphQLError('Only the creator can delete this document', {
      extensions: { code: 'FORBIDDEN' },
    });
  }
  throw err;
}

/** The visible document, or NOT_FOUND — hidden-team and cross-org ids look identical. */
async function requireVisibleDocument(ctx: AuthedContext, id: string) {
  const scope = await documentScope(ctx);
  const existing = await ctx.services.document.findVisibleById(id, scope);
  if (!existing) {
    throw new GraphQLError('Document not found', { extensions: { code: 'NOT_FOUND' } });
  }
  return { existing, scope };
}

/**
 * Write gate for team-scoped documents: the caller must be a NON-guest member
 * of the owning team — the rule the collaborative-editing server already
 * applies (a team doc is only openable by that team's members), and the one
 * cycle mutations apply to guests. Workspace-level docs (no team) stay open
 * to every org member. Reads keep the visibility-only rule.
 */
async function requireDocumentWriteAccess(ctx: AuthedContext, teamId: string | null | undefined) {
  if (teamId) {
    await requireTeamMemberNotGuest(ctx.prisma, teamId, ctx.userId, ctx.orgId);
  }
}

export const documentResolvers = {
  Mutation: {
    documentArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      {
        const { existing } = await requireVisibleDocument(ctx, id);
        await requireDocumentWriteAccess(ctx, existing.teamId);
        requireArchiveAccess(ctx, existing);
      }

      const document = await ctx.services.document.archive(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'A',
        'Document',
        id,
        document,
      );
      return { document, lastSyncId: sync.id.toString(), success: true };
    },

    documentCreate: async (
      _parent: unknown,
      { input }: { input: DocumentCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const scope = await documentScope(ctx);
      // A hidden team falls through to the service's NOT_FOUND so the gate
      // never confirms that a private team exists.
      if (!input.teamId || !scope.hiddenTeamIds.includes(input.teamId)) {
        await requireDocumentWriteAccess(ctx, input.teamId);
      }
      let document: Awaited<ReturnType<typeof ctx.services.document.create>>;
      try {
        document = await ctx.services.document.create(scope, ctx.userId, input);
      } catch (err) {
        mapDocumentError(err);
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'Document',
        document.id,
        document,
      );
      notifyMentioned(ctx, document, mentionedUserIdsFromHtml(document.content ?? ''));
      return { document, lastSyncId: sync.id.toString(), success: true };
    },

    documentDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      {
        const { existing } = await requireVisibleDocument(ctx, id);
        await requireDocumentWriteAccess(ctx, existing.teamId);
      }

      try {
        await ctx.services.document.delete(id, ctx.userId);
      } catch (err) {
        mapDocumentError(err);
      }

      const sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'D', 'Document', id, null);
      return { lastSyncId: sync.id.toString(), success: true };
    },

    documentUnarchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      {
        const { existing } = await requireVisibleDocument(ctx, id);
        await requireDocumentWriteAccess(ctx, existing.teamId);
        requireArchiveAccess(ctx, existing);
      }

      const document = await ctx.services.document.unarchive(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Document',
        id,
        document,
      );
      return { document, lastSyncId: sync.id.toString(), success: true };
    },

    documentUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: DocumentUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const { existing, scope } = await requireVisibleDocument(ctx, id);
      await requireDocumentWriteAccess(ctx, existing.teamId);

      let document: Awaited<ReturnType<typeof ctx.services.document.update>>;
      try {
        document = await ctx.services.document.update(id, input, scope);
      } catch (err) {
        mapDocumentError(err);
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Document',
        id,
        document,
      );
      if (input.content !== undefined) {
        notifyMentioned(ctx, document, newlyMentionedUserIds(existing.content, document.content));
      }
      return { document, lastSyncId: sync.id.toString(), success: true };
    },
  },

  Query: {
    document: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return ctx.services.document.findVisibleById(id, await documentScope(ctx));
    },

    documents: async (
      _parent: unknown,
      {
        teamId,
        projectId,
        includeArchived,
      }: { teamId?: string; projectId?: string; includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      return ctx.services.document.findByOrg(await documentScope(ctx), {
        includeArchived: includeArchived ?? false,
        projectId: projectId ?? undefined,
        teamId: teamId ?? undefined,
      });
    },
  },
};
