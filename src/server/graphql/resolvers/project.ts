import { GraphQLError } from 'graphql';
import type { Prisma, Project, ProjectStatusType, ProjectUpdate } from '../../../generated/prisma';
import { buildGuestVisibilityWhere } from '../../lib/issue-visibility';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from '../../lib/limits';
import { logger } from '../../lib/logger';
import { clampLimit } from '../../lib/pagination';
import { isOrgAdmin, requireAuth, requireOrgNotGuest } from '../../middleware/auth';
import { IssueService } from '../../services/issue.service';
import type {
  ProjectCreateInput,
  ProjectMilestoneCreateInput,
  ProjectMilestoneUpdateInput,
  ProjectUpdateCreateInput,
  ProjectUpdateInput,
  ProjectUpdateUpdateInput,
} from '../../services/project.service';
import type { SyncActionRow } from '../../services/sync.service';
import type { GraphQLContext } from '../context';
import { syncInitiativeRollups } from '../initiative-rollup';
import { getRequestVisibility } from '../request-visibility';
import { canSeeTeam } from '../team-access';

// Shared by projectCreate/projectUpdate: both map a ProjectValidationError to
// a BAD_USER_INPUT GraphQLError and rethrow anything else unchanged.
function mapProjectError(err: unknown): never {
  if ((err as Error).name === 'ProjectValidationError') {
    throw new GraphQLError((err as Error).message, {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
  throw err;
}

/**
 * Archiving, restoring or deleting a project — or moving its status — changes
 * what every linked initiative rolls up.
 */
async function syncLinkedInitiativeRollups(
  ctx: GraphQLContext,
  orgId: string,
  projectId: string,
  sync: SyncActionRow,
): Promise<SyncActionRow> {
  const initiatives = await ctx.services.initiative.getInitiativesForProject(projectId);
  return syncInitiativeRollups(
    ctx,
    orgId,
    initiatives.map(i => i.id),
    sync,
  );
}

export const projectResolvers = {
  Mutation: {
    projectAddMember: async (
      _parent: unknown,
      { projectId, userId }: { projectId: string; userId: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(projectId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const isOrgMember = await ctx.services.organization.isMember(ctx.orgId, userId);
      if (!isOrgMember) {
        throw new GraphQLError('User is not a member of this organization', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await ctx.services.project.addMember(projectId, userId);
      const project = await ctx.services.project.findById(projectId);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectAddTeam: async (
      _parent: unknown,
      { projectId, teamId }: { projectId: string; teamId: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(projectId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const team = await ctx.services.team.findById(teamId);
      if (!team || team.organizationId !== ctx.orgId) {
        throw new GraphQLError('Team not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await ctx.services.project.addTeam(projectId, teamId);
      const project = await ctx.services.project.findById(projectId);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const project = await ctx.services.project.archive(id);
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'A', 'Project', id, project);
      sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, id, sync);
      return { lastSyncId: sync.id.toString(), project, success: true };
    },
    projectCreate: async (
      _parent: unknown,
      { input }: { input: ProjectCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      if (input.teamIds && input.teamIds.length > 0) {
        try {
          await ctx.services.team.assertAllInOrg(input.teamIds, ctx.orgId);
        } catch (err) {
          const error = err as Error;
          if (error.name === 'TeamNotFoundError') {
            throw new GraphQLError('One or more teams not found', {
              extensions: { code: 'NOT_FOUND' },
            });
          }
          if (error.name === 'TeamCrossOrgError') {
            throw new GraphQLError(error.message, {
              extensions: { code: 'FORBIDDEN' },
            });
          }
          throw err;
        }
      }

      let project: Awaited<ReturnType<typeof ctx.services.project.create>>;
      try {
        project = await ctx.services.project.create(ctx.orgId, ctx.userId, input);
      } catch (err) {
        mapProjectError(err);
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'Project',
        project.id,
        project,
      );
      void ctx.services.webhook
        .dispatchEvent(ctx.orgId, 'project.created', project)
        .catch(err => logger.error({ err }, 'webhook dispatch failed: project.created'));
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      // ProjectService.delete is a soft-delete (sets archivedAt + trashed),
      // so the InitiativeProject rows still exist in Postgres. We must NOT
      // emit `'D' InitiativeProject` sync actions — clients that drop the
      // rows would see them reappear on next bootstrap. recomputeProgress
      // already filters archived+trashed projects out of the rollup, and
      // the project store's `.all` getter hides them from list views.
      await ctx.services.project.delete(id);
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'D', 'Project', id, null);
      sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, id, sync);
      return { lastSyncId: sync.id.toString(), success: true };
    },

    // ─── Milestones ──────────────────────────────────────────────────────────

    projectMilestoneCreate: async (
      _parent: unknown,
      { input }: { input: ProjectMilestoneCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const project = await ctx.services.project.findById(input.projectId);
      if (!project || project.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const milestone = await ctx.services.project.createMilestone(input);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'ProjectMilestone',
        milestone.id,
        milestone,
      );
      return {
        lastSyncId: sync.id.toString(),
        projectMilestone: milestone,
        success: true,
      };
    },

    projectMilestoneDelete: async (
      _parent: unknown,
      { id }: { id: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findMilestoneById(id);
      if (!existing) {
        throw new GraphQLError('Milestone not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const milestoneProject = await ctx.services.project.findById(existing.projectId);
      if (!milestoneProject || milestoneProject.organizationId !== ctx.orgId) {
        throw new GraphQLError('Milestone not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await ctx.services.project.deleteMilestone(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'D',
        'ProjectMilestone',
        id,
        null,
      );
      return { lastSyncId: sync.id.toString(), success: true };
    },

    projectMilestoneUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: ProjectMilestoneUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findMilestoneById(id);
      if (!existing) {
        throw new GraphQLError('Milestone not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const milestoneProject = await ctx.services.project.findById(existing.projectId);
      if (!milestoneProject || milestoneProject.organizationId !== ctx.orgId) {
        throw new GraphQLError('Milestone not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const milestone = await ctx.services.project.updateMilestone(id, input);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'ProjectMilestone',
        id,
        milestone,
      );
      return {
        lastSyncId: sync.id.toString(),
        projectMilestone: milestone,
        success: true,
      };
    },

    projectRemoveMember: async (
      _parent: unknown,
      { projectId, userId }: { projectId: string; userId: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(projectId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await ctx.services.project.removeMember(projectId, userId);
      const project = await ctx.services.project.findById(projectId);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectRemoveTeam: async (
      _parent: unknown,
      { projectId, teamId }: { projectId: string; teamId: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(projectId);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      await ctx.services.project.removeTeam(projectId, teamId);
      const project = await ctx.services.project.findById(projectId);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      return { lastSyncId: sync.id.toString(), project, success: true };
    },
    projectUnarchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const project = await ctx.services.project.unarchive(id);
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Project', id, project);
      // The mirror of archive: the project counts toward its initiatives'
      // progress again.
      sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, id, sync);
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: ProjectUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findById(id);
      if (!existing || existing.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      let project: Awaited<ReturnType<typeof ctx.services.project.update>>;
      try {
        project = await ctx.services.project.update(id, input);
      } catch (err) {
        mapProjectError(err);
      }
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Project', id, project);
      void ctx.services.webhook
        .dispatchEvent(ctx.orgId, 'project.updated', project)
        .catch(err => logger.error({ err }, 'webhook dispatch failed: project.updated'));

      // A project's statusType feeds initiative roll-up — recompute every
      // linked initiative when it changes. Each recomputed initiative gets its
      // own SyncAction so remote clients see the change without a full
      // bootstrap.
      //
      // NOTE: we intentionally do NOT compare `progress` here — `Project.update`
      // never writes the stored `progress` column (it is recomputed on read),
      // so `existing.progress === project.progress` always. Progress actually
      // moves when an issue's state changes, which today does not cascade to
      // initiative roll-up; that gap is tracked in REVIEW_BACKLOG (§ initiative
      // progress refresh on issue change) because doing it on every issue
      // mutation needs a perf pass first.
      if (existing.statusType !== project.statusType) {
        sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, id, sync);
      }
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    // ─── Project Updates ─────────────────────────────────────────────────────

    projectUpdateCreate: async (
      _parent: unknown,
      { input }: { input: ProjectUpdateCreateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const project = await ctx.services.project.findById(input.projectId);
      if (!project || project.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const { project: updatedProject, update } = await ctx.services.project.createProjectUpdate({
        ...input,
        userId: ctx.userId,
      });
      let sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'ProjectUpdate',
        update.id,
        update,
      );
      // Reporting a health also moves the project's own badge.
      if (updatedProject) {
        sync = await ctx.services.sync.createSyncAction(
          ctx.orgId,
          'U',
          'Project',
          updatedProject.id,
          updatedProject,
        );
      }
      return {
        lastSyncId: sync.id.toString(),
        projectUpdate: update,
        success: true,
      };
    },

    projectUpdateDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findProjectUpdateById(id);
      if (!existing) {
        throw new GraphQLError('Project update not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const updateProject = await ctx.services.project.findById(existing.projectId);
      if (!updateProject || updateProject.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project update not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      if (existing.userId !== ctx.userId && !isOrgAdmin(ctx)) {
        throw new GraphQLError('Only the author or an admin can delete this update', {
          extensions: { code: 'FORBIDDEN' },
        });
      }

      await ctx.services.project.deleteProjectUpdate(id);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'D',
        'ProjectUpdate',
        id,
        null,
      );
      return { lastSyncId: sync.id.toString(), success: true };
    },

    projectUpdateUpdate: async (
      _parent: unknown,
      { id, input }: { id: string; input: ProjectUpdateUpdateInput },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      const existing = await ctx.services.project.findProjectUpdateById(id);
      if (!existing) {
        throw new GraphQLError('Project update not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      const updateProject = await ctx.services.project.findById(existing.projectId);
      if (!updateProject || updateProject.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project update not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }

      if (existing.userId !== ctx.userId) {
        throw new GraphQLError('Only the author can edit this update', {
          extensions: { code: 'FORBIDDEN' },
        });
      }

      const update = await ctx.services.project.updateProjectUpdate(id, input);
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'ProjectUpdate',
        id,
        update,
      );
      return {
        lastSyncId: sync.id.toString(),
        projectUpdate: update,
        success: true,
      };
    },
  },

  Project: {
    creator: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      if (!project.creatorId) {
        return null;
      }
      return ctx.loaders.user.load(project.creatorId);
    },

    issues: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      // A project spans teams, so this list is a backdoor around the
      // team-scoped `issues` query unless it applies the same scope: nothing
      // from private teams the caller is outside of, and only their own work
      // on teams where they are a guest. Snoozed rows are hidden for the same
      // reason.
      requireAuth(ctx);
      const { guestTeamIds, hiddenTeamIds, userId } = await getRequestVisibility(ctx);
      const ands: Prisma.IssueWhereInput[] = [IssueService.snoozeHideClause()];
      if (hiddenTeamIds.length > 0) {
        ands.push({ teamId: { notIn: hiddenTeamIds } });
      }
      if (guestTeamIds.length > 0) {
        ands.push(buildGuestVisibilityWhere({ guestTeamIds, userId }));
      }
      return ctx.prisma.issue.findMany({
        orderBy: { sortOrder: 'asc' },
        where: {
          AND: ands,
          archivedAt: null,
          projectId: project.id,
          trashed: false,
        },
      });
    },

    lead: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      if (!project.leadId) {
        return null;
      }
      return ctx.loaders.user.load(project.leadId);
    },

    members: async (project: Project, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.project.getMembers(project.id),

    milestones: async (project: Project, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.project.getMilestones(project.id),

    progress: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      const result = await ctx.loaders.projectProgress.load(project.id);
      return result.progress;
    },

    // N+1 SKIPPED INTENTIONALLY (see loaders.ts task notes / code review):
    // recordProgressSnapshotIfStale is a conditional read-modify-write per
    // project (findUnique, then — only when today's snapshot is missing —
    // two count()s + two aggregate()s + one update()). Batching the write
    // path would mean duplicating that aggregation/write logic (which
    // lives in ProjectService, out of this pass's edit scope) into a
    // loader, with real correctness risk: the per-project "is today's
    // entry already present" check and the exact appendOrReplaceToday
    // semantics would have to be reimplemented byte-for-byte outside the
    // service that owns them. The staleness check IS naturally
    // self-limiting — once any request has stamped today's snapshot for a
    // project, every subsequent progressHistory read that day short-
    // circuits on the single findUnique with no further queries — so the
    // full N-query storm only recurs once per UTC day per active project,
    // not on every list request. Left as-is; correctness over cleanup.
    progressHistory: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      const snapshot = await ctx.services.project.recordProgressSnapshotIfStale(project.id);
      // Each history array is daily-aligned by `t`; merge them on date so the
      // client receives one row per day with all four metrics.
      const byDate = new Map<
        string,
        {
          completedIssueCount: number;
          issueCount: number;
          completedScope: number;
          scope: number;
        }
      >();
      const ensure = (t: string) => {
        let row = byDate.get(t);
        if (!row) {
          row = { completedIssueCount: 0, completedScope: 0, issueCount: 0, scope: 0 };
          byDate.set(t, row);
        }
        return row;
      };
      for (const e of snapshot.completedIssueCountHistory) {
        ensure(e.t).completedIssueCount = e.v;
      }
      for (const e of snapshot.issueCountHistory) {
        ensure(e.t).issueCount = e.v;
      }
      for (const e of snapshot.completedScopeHistory) {
        ensure(e.t).completedScope = e.v;
      }
      for (const e of snapshot.scopeHistory) {
        ensure(e.t).scope = e.v;
      }
      return Array.from(byDate.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, v]) => ({ date, ...v }));
    },

    scope: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      const result = await ctx.loaders.projectProgress.load(project.id);
      return result.scope;
    },

    teams: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      const teams = await ctx.services.project.getTeams(project.id);
      const visible = await Promise.all(teams.map(team => canSeeTeam(ctx, team)));
      return teams.filter((_, i) => visible[i]);
    },

    updates: async (project: Project, _args: unknown, ctx: GraphQLContext) =>
      ctx.services.project.getProjectUpdates(project.id),
  },

  ProjectMilestone: {},

  ProjectUpdate: {
    user: async (update: ProjectUpdate, _args: unknown, ctx: GraphQLContext) =>
      ctx.loaders.user.load(update.userId),
  },

  Query: {
    project: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireAuth(ctx);

      const project = await ctx.services.project.findById(id);
      if (!project || project.organizationId !== ctx.orgId) {
        throw new GraphQLError('Project not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return project;
    },

    projects: async (
      _parent: unknown,
      args: {
        filter?: { statusType?: ProjectStatusType; health?: string; leadId?: string };
        first?: number;
        after?: string;
        includeArchived?: boolean;
        archivedOnly?: boolean;
      },
      ctx: GraphQLContext,
    ) => {
      requireAuth(ctx);

      const filtered = await ctx.services.project.findByOrgId(
        ctx.orgId,
        args.includeArchived ?? false,
        args.filter,
        args.archivedOnly ?? false,
      );

      // Cursor pagination
      let start = 0;
      if (args.after) {
        const idx = filtered.findIndex(p => p.id === args.after);
        if (idx >= 0) {
          start = idx + 1;
        }
      }
      // Clamp to MAX_LIST_LIMIT — previously unclamped, so a client-supplied
      // `first` could force an unbounded in-memory slice.
      const limit = clampLimit(args.first, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT);
      const page = filtered.slice(start, start + limit);

      return {
        edges: page.map(p => ({ cursor: p.id, node: p })),
        nodes: page,
        pageInfo: {
          endCursor: page[page.length - 1]?.id ?? null,
          hasNextPage: start + limit < filtered.length,
          hasPreviousPage: start > 0,
          startCursor: page[0]?.id ?? null,
        },
        totalCount: filtered.length,
      };
    },
  },
};
