import { GraphQLError } from 'graphql';
import { isProjectVisible } from '../../lib/entity-visibility';
import { requireAuth, requireOrgAdmin } from '../../middleware/auth';
import type { RoadmapUpsertInput } from '../../services/roadmap.service';
import { RoadmapNotFoundError, RoadmapPasswordError } from '../../services/roadmap.service';
import { audit } from '../audit';
import type { GraphQLContext } from '../context';
import { getRequestVisibility } from '../request-visibility';
import { mapServiceError } from '../types/errors';

const ROADMAP_UPSERT_ERRORS = {
  BAD_USER_INPUT: [
    'RoadmapPasswordTooLongError',
    'RoadmapSlugConflictError',
    'RoadmapSlugInvalidError',
  ],
} as const;

export const roadmapResolvers = {
  Mutation: {
    projectSetRoadmapVisible: async (
      _parent: unknown,
      { id, visible }: { id: string; visible: boolean },
      ctx: GraphQLContext,
    ) => {
      // Publishes the project to an anonymous page, so the same bar as managing
      // the roadmap itself.
      requireOrgAdmin(ctx);

      const project = await ctx.services.project.findById(id);
      if (
        !project ||
        project.organizationId !== ctx.orgId ||
        !isProjectVisible(await getRequestVisibility(ctx), id)
      ) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const updated = await ctx.services.project.setRoadmapVisible(id, visible);

      const sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Project', id, updated);
      audit(ctx, 'project.roadmap_visibility_changed', 'Project', id, { visible });
      return {
        lastSyncId: sync.id.toString(),
        project: updated,
        success: true,
      };
    },

    publicRoadmapUpsert: async (
      _parent: unknown,
      { input }: { input: RoadmapUpsertInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgAdmin(ctx);

      const urlKey = (await ctx.services.organization.getUrlKey(ctx.orgId)) ?? ctx.orgId;

      try {
        const roadmap = await ctx.services.roadmap.upsert(ctx.orgId, urlKey, input);
        // PublicRoadmap is a workspace-only setting — no client-side sync store.
        // Return the current lastSyncId without creating a spurious sync action.
        const lastSyncId = await ctx.services.sync.getLastSyncId(ctx.orgId);
        // What was sent and where the page now stands. The password itself is
        // never recorded — only whether one was set or cleared.
        audit(ctx, 'roadmap.updated', 'PublicRoadmap', roadmap.id, {
          changed: Object.keys(input).filter(
            k => (input as Record<string, unknown>)[k] !== undefined,
          ),
          enabled: roadmap.enabled,
          hasPassword: !!roadmap.passwordHash,
          slug: roadmap.slug,
        });
        return {
          lastSyncId: lastSyncId.toString(),
          roadmap: { ...roadmap, hasPassword: !!roadmap.passwordHash },
          success: true,
        };
      } catch (err) {
        mapServiceError(err, ROADMAP_UPSERT_ERRORS);
      }
    },
  },

  Query: {
    publicRoadmap: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const roadmap = await ctx.services.roadmap.findByOrgId(ctx.orgId);
      if (!roadmap) {
        return null;
      }
      return { ...roadmap, hasPassword: !!roadmap.passwordHash };
    },

    publicRoadmapPage: async (
      _parent: unknown,
      { password, slug }: { password?: string; slug: string },
      ctx: GraphQLContext,
    ) => {
      // Public query — no requireAuth
      const roadmap = await ctx.services.roadmap.findLiveBySlug(slug);

      if (!roadmap) {
        throw new GraphQLError('Roadmap not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const requiresPassword = !!roadmap.passwordHash && !password;

      if (roadmap.passwordHash && password) {
        // A public page with a shared password is a brute-force target, and
        // every attempt costs a scrypt. Count attempts per (roadmap, IP) with
        // an org-wide backstop per roadmap so a distributed guess still
        // slows down. Fail-closed: an outage of the counter must not turn
        // the password check into an unlimited oracle.
        if (await ctx.services.roadmap.isPasswordAttemptLimited(roadmap.id, ctx.clientIp ?? null)) {
          throw new GraphQLError('Too many password attempts — try again later', {
            extensions: { code: 'RATELIMITED' },
          });
        }
        const valid = await ctx.services.roadmap.verifyPassword(roadmap, password);
        if (!valid) {
          throw new GraphQLError('Invalid password', {
            extensions: { code: 'FORBIDDEN' },
          });
        }
      }

      if (requiresPassword) {
        return {
          projects: [],
          requiresPassword: true,
          roadmap: { ...roadmap, hasPassword: true },
        };
      }

      try {
        // Password already verified above; omit it to skip the redundant scrypt in getRoadmapProjects
        const projects = await ctx.services.roadmap.getRoadmapProjects(roadmap.organizationId);
        return {
          projects,
          requiresPassword: false,
          roadmap: { ...roadmap, hasPassword: !!roadmap.passwordHash },
        };
      } catch (err) {
        if (err instanceof RoadmapNotFoundError || err instanceof RoadmapPasswordError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'FORBIDDEN' },
          });
        }
        throw err;
      }
    },
  },
};
