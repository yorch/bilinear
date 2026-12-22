import { GraphQLError } from 'graphql';
import type { IssueTemplate } from '../../../generated/prisma';
import { requireAuth, requireTeamMember, requireTeamMemberNotGuest } from '../../middleware/auth';
import type {
  IssueTemplateCreateInput,
  IssueTemplateUpdateInput,
} from '../../services/issue-template.service';
import type { GraphQLContext } from '../context';

/** Setting a new default clears the flag on its siblings; tell every client. */
async function broadcastUndefaulted(
  ctx: GraphQLContext & { orgId: string },
  templates: IssueTemplate[],
): Promise<void> {
  for (const template of templates) {
    await ctx.services.sync.createSyncAction(
      ctx.orgId,
      'U',
      'IssueTemplate',
      template.id,
      template,
    );
  }
}

export const issueTemplateResolvers = {
  IssueTemplate: {
    creator: async (template: IssueTemplate, _args: unknown, ctx: GraphQLContext) => {
      if (!template.creatorId) {
        return null;
      }
      return ctx.services.user.findById(template.creatorId);
    },
    team: async (template: IssueTemplate, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.team.findById(template.teamId),
  },
  Mutation: {
    issueTemplateArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const existing = await ctx.services.issueTemplate.findById(id);
      if (!existing) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const team = await ctx.services.team.findById(existing.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, existing.teamId, ctx.userId, ctx.orgId);
      const template = await ctx.services.issueTemplate.archive(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'A',
        'IssueTemplate',
        id,
        template,
      );
      return {
        issueTemplate: template,
        lastSyncId: sync.id.toString(),
        success: true,
      };
    },
    issueTemplateCreate: async (
      _parent: unknown,
      { input }: { input: IssueTemplateCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await requireTeamMemberNotGuest(ctx.prisma, input.teamId, ctx.userId, ctx.orgId);
      const team = await ctx.services.team.findById(input.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const { template, undefaulted } = await ctx.services.issueTemplate.create(input, ctx.userId);
      await broadcastUndefaulted(ctx, undefaulted);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'IssueTemplate',
        template.id,
        template,
      );
      return {
        issueTemplate: template,
        lastSyncId: sync.id.toString(),
        success: true,
      };
    },
    issueTemplateDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const existing = await ctx.services.issueTemplate.findById(id);
      if (!existing) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const team = await ctx.services.team.findById(existing.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, existing.teamId, ctx.userId, ctx.orgId);
      await ctx.services.issueTemplate.delete(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'D',
        'IssueTemplate',
        id,
        null,
      );
      return { lastSyncId: sync.id.toString(), success: true };
    },
    issueTemplateUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: IssueTemplateUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      const existing = await ctx.services.issueTemplate.findById(id);
      if (!existing) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const team = await ctx.services.team.findById(existing.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMemberNotGuest(ctx.prisma, existing.teamId, ctx.userId, ctx.orgId);
      const { template, undefaulted } = await ctx.services.issueTemplate.update(id, input);
      await broadcastUndefaulted(ctx, undefaulted);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'IssueTemplate',
        id,
        template,
      );
      return {
        issueTemplate: template,
        lastSyncId: sync.id.toString(),
        success: true,
      };
    },
  },
  Query: {
    issueTemplate: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      const template = await ctx.services.issueTemplate.findById(id);
      if (!template) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      const team = await ctx.services.team.findById(template.teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Template not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      await requireTeamMember(ctx.prisma, template.teamId, ctx.userId, ctx.orgId);
      return template;
    },
    issueTemplates: async (
      _parent: unknown,
      { teamId, includeArchived }: { teamId: string; includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);
      await requireTeamMember(ctx.prisma, teamId, ctx.userId, ctx.orgId);
      return ctx.services.issueTemplate.findByTeamId(teamId, includeArchived ?? false);
    },
  },
};
