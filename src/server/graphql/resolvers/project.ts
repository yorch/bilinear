import { GraphQLError } from 'graphql';
import type { Prisma, Project, ProjectStatusType, ProjectUpdate } from '../../../generated/prisma';
import { isProjectVisible } from '../../lib/entity-visibility';
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from '../../lib/limits';
import { logger } from '../../lib/logger';
import { clampLimit } from '../../lib/pagination';
import { getSyncVisibility } from '../../lib/sync-visibility';
import { UUID_RE } from '../../lib/uuid';
import { isOrgAdmin, requireAuth, requireOrgNotGuest } from '../../middleware/auth';
import { issueVisibilityWhere } from '../../services/analytics.service';
import { IssueService } from '../../services/issue.service';
import type {
  ProjectCreateInput,
  ProjectMilestoneCreateInput,
  ProjectMilestoneUpdateInput,
  ProjectUpdateCreateInput,
  ProjectUpdateInput,
  ProjectUpdateUpdateInput,
} from '../../services/project.service';
import type { GraphQLContext } from '../context';
import { syncLinkedInitiativeRollups } from '../project-sync';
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

type AuthedContext = GraphQLContext & { orgId: string; userId: string };

/**
 * The project, or NOT_FOUND. One that is missing, in another org, or hidden
 * behind private teams gets the same answer, so an id cannot be probed.
 */
async function requireVisibleProject(
  ctx: AuthedContext,
  id: string,
  notFound = 'Project not found',
): Promise<Project> {
  const project = await ctx.services.project.findById(id);
  if (
    !project ||
    project.organizationId !== ctx.orgId ||
    !isProjectVisible(await getRequestVisibility(ctx), project.id)
  ) {
    throw new GraphQLError(notFound, { extensions: { code: 'NOT_FOUND' } });
  }
  return project;
}

/** The project's teams the caller may see, and how many others it has. */
async function splitTeams(ctx: GraphQLContext, projectId: string) {
  const teams = await ctx.services.project.getTeams(projectId);
  const seen = await Promise.all(teams.map(team => canSeeTeam(ctx, team)));
  const visible = teams.filter((_, i) => seen[i]);
  return { hiddenCount: teams.length - visible.length, visible };
}

/** The same answer for a team that does not exist and one the caller cannot see. */
async function requireVisibleTeam(ctx: AuthedContext, teamId: string): Promise<void> {
  const team = await ctx.services.team.findById(teamId);
  if (!team || !(await canSeeTeam(ctx, team))) {
    throw new GraphQLError('Team not found', { extensions: { code: 'NOT_FOUND' } });
  }
}

/**
 * Changing a project's teams can hide it from the person doing it (an admin
 * outside the private team, or someone removing its last public one). They stay
 * on as a project member rather than lose it. Reads the scope afresh: the
 * request's own was resolved before the change.
 */
async function keepActorOnProject(ctx: AuthedContext, projectId: string): Promise<void> {
  const visibility = await getSyncVisibility(ctx.prisma, ctx.userId, ctx.orgId);
  if (!isProjectVisible(visibility, projectId)) {
    await ctx.services.project.addMember(projectId, ctx.userId);
  }
}

/** A project hidden behind private teams goes only to the hooks of those teams. */
async function dispatchProjectEvent(
  ctx: AuthedContext,
  event: 'project.created' | 'project.updated',
  project: Project,
): Promise<void> {
  const teams = await ctx.services.project.getTeams(project.id);
  if (teams.length > 0 && teams.every(team => team.private)) {
    await ctx.services.webhook.dispatchEvents(
      ctx.orgId,
      event,
      teams.map(team => ({ data: project, teamId: team.id, teamScopedOnly: true })),
    );
  } else {
    await ctx.services.webhook.dispatchEvent(ctx.orgId, event, project);
  }
}

/** Counts of the issues this caller can see, matching `Project.issues` and the burn-up. */
async function issueCountScope(ctx: GraphQLContext): Promise<Prisma.IssueWhereInput> {
  return issueVisibilityWhere(await getRequestVisibility(ctx));
}

export const projectResolvers = {
  Mutation: {
    projectAddMember: async (
      _parent: unknown,
      { projectId, userId }: { projectId: string; userId: string },
      ctx: GraphQLContext,
    ) => {
      requireOrgNotGuest(ctx);

      await requireVisibleProject(ctx, projectId);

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

      await requireVisibleProject(ctx, projectId);

      await requireVisibleTeam(ctx, teamId);

      await ctx.services.project.addTeam(projectId, teamId);
      await keepActorOnProject(ctx, projectId);
      const project = await ctx.services.project.findById(projectId);
      let sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      // Its teams decide whether it counts toward initiative progress.
      sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, projectId, sync);
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectArchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      await requireVisibleProject(ctx, id);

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
        const visible = await Promise.all(
          input.teamIds.map(id => canSeeTeam(ctx, { id, organizationId: ctx.orgId })),
        );
        if (visible.includes(false)) {
          throw new GraphQLError('One or more teams not found', {
            extensions: { code: 'NOT_FOUND' },
          });
        }
      }

      let project: Awaited<ReturnType<typeof ctx.services.project.create>>;
      try {
        project = await ctx.services.project.create(ctx.orgId, ctx.userId, input);
      } catch (err) {
        mapProjectError(err);
      }
      if (input.teamIds?.length) {
        await keepActorOnProject(ctx, project.id);
      }
      const sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'I',
        'Project',
        project.id,
        project,
      );
      void dispatchProjectEvent(ctx, 'project.created', project).catch(err =>
        logger.error({ err }, 'webhook dispatch failed: project.created'),
      );
      return { lastSyncId: sync.id.toString(), project, success: true };
    },

    projectDelete: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      await requireVisibleProject(ctx, id);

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

      await requireVisibleProject(ctx, input.projectId);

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

      await requireVisibleProject(ctx, existing.projectId, 'Milestone not found');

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

      await requireVisibleProject(ctx, existing.projectId, 'Milestone not found');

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

      await requireVisibleProject(ctx, projectId);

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

      await requireVisibleProject(ctx, projectId);

      await requireVisibleTeam(ctx, teamId);

      await ctx.services.project.removeTeam(projectId, teamId);
      await keepActorOnProject(ctx, projectId);
      const project = await ctx.services.project.findById(projectId);
      let sync = await ctx.services.sync.createSyncAction(
        ctx.orgId,
        'U',
        'Project',
        projectId,
        project,
      );
      sync = await syncLinkedInitiativeRollups(ctx, ctx.orgId, projectId, sync);
      return { lastSyncId: sync.id.toString(), project, success: true };
    },
    projectUnarchive: async (_parent: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      requireOrgNotGuest(ctx);

      await requireVisibleProject(ctx, id);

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

      const existing = await requireVisibleProject(ctx, id);

      let project: Awaited<ReturnType<typeof ctx.services.project.update>>;
      try {
        project = await ctx.services.project.update(id, input);
      } catch (err) {
        mapProjectError(err);
      }
      let sync = await ctx.services.sync.createSyncAction(ctx.orgId, 'U', 'Project', id, project);
      void dispatchProjectEvent(ctx, 'project.updated', project).catch(err =>
        logger.error({ err }, 'webhook dispatch failed: project.updated'),
      );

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

      await requireVisibleProject(ctx, input.projectId);

      const { project: updatedProject, update } = await ctx.services.project
        .createProjectUpdate({ ...input, userId: ctx.userId })
        .catch(mapProjectError);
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

      await requireVisibleProject(ctx, existing.projectId, 'Project update not found');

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

      await requireVisibleProject(ctx, existing.projectId, 'Project update not found');

      if (existing.userId !== ctx.userId) {
        throw new GraphQLError('Only the author can edit this update', {
          extensions: { code: 'FORBIDDEN' },
        });
      }

      const update = await ctx.services.project
        .updateProjectUpdate(id, input)
        .catch(mapProjectError);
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

    hiddenTeamCount: async (project: Project, _args: unknown, ctx: GraphQLContext) =>
      (await splitTeams(ctx, project.id)).hiddenCount,

    issues: async (project: Project, _args: unknown, ctx: GraphQLContext) => {
      // A project spans teams, so this list is a backdoor around the
      // team-scoped `issues` query unless it applies the same scope: nothing
      // from private teams the caller is outside of, and only their own work
      // on teams where they are a guest. Snoozed rows are hidden for the same
      // reason.
      requireAuth(ctx);
      return ctx.prisma.issue.findMany({
        orderBy: { sortOrder: 'asc' },
        where: {
          AND: [IssueService.snoozeHideClause(), await issueCountScope(ctx)],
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
      // The stored history counts every issue. Someone who cannot see all of
      // them gets the same days recounted over the ones they can.
      const stored = await ctx.services.project.recordProgressSnapshotIfStale(project.id);
      const scope = await issueCountScope(ctx);
      const snapshot =
        Object.keys(scope).length === 0
          ? stored
          : await ctx.services.project.recountProgressHistory(
              project.id,
              stored.issueCountHistory.map(e => e.t),
              scope,
            );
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

    teams: async (project: Project, _args: unknown, ctx: GraphQLContext) =>
      (await splitTeams(ctx, project.id)).visible,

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

      // Postgres rejects a malformed uuid outright; to the caller it is just not there.
      if (!UUID_RE.test(id)) {
        throw new GraphQLError('Project not found', { extensions: { code: 'NOT_FOUND' } });
      }
      return requireVisibleProject(ctx, id);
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
        (await getRequestVisibility(ctx)).hiddenProjectIds,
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
