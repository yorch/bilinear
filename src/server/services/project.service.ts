import { PROJECT_HEALTH_OPTIONS } from '@/lib/project-constants';
import type {
  Prisma,
  PrismaClient,
  Project,
  ProjectMilestone,
  ProjectStatusType,
  ProjectUpdate,
} from '../../generated/prisma';
import { isValidProjectRange } from '../../lib/project-dates';
import { assertMaxLength, MAX_RICH_TEXT_DATA_LENGTH, MAX_RICH_TEXT_LENGTH } from '../lib/limits';
import {
  applyStatusTransitionTimestamps,
  type StatusTimestampTransition,
} from '../lib/status-timestamps';
import { UUID_RE } from '../lib/uuid';

export interface ProgressHistory {
  completedIssueCountHistory: ProgressHistoryEntry[];
  completedScopeHistory: ProgressHistoryEntry[];
  issueCountHistory: ProgressHistoryEntry[];
  scopeHistory: ProgressHistoryEntry[];
}

export interface ProgressHistoryEntry {
  /** UTC date in YYYY-MM-DD form */
  t: string;
  v: number;
}

function parseHistory(value: unknown): ProgressHistoryEntry[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.filter(
    (e): e is ProgressHistoryEntry =>
      typeof e === 'object' &&
      e !== null &&
      typeof (e as { t?: unknown }).t === 'string' &&
      typeof (e as { v?: unknown }).v === 'number',
  );
}

/**
 * Lifecycle-timestamp patch applied when transitioning into each statusType.
 * Stamps the entered status's marker and clears the others so reverting
 * (e.g. completed → inProgress, or completed → paused) doesn't leave a
 * stale terminal timestamp behind. Mirrors InitiativeService's
 * `STATUS_TRANSITION_CLEARS` table — both are applied via the shared
 * `applyStatusTransitionTimestamps` helper (see
 * `src/server/lib/status-timestamps.ts`). `startedAt: 'now'` is only
 * actually applied on first entry into `inProgress` — see the `current`
 * check below, which preserves the original start across a no-op re-save or
 * a paused → inProgress resume.
 */
const STATUS_TRANSITION_CLEARS: Record<string, StatusTimestampTransition> = {
  backlog: { canceledAt: 'clear', completedAt: 'clear', startedAt: 'clear' },
  canceled: { canceledAt: 'now', completedAt: 'clear', startedAt: 'leave' },
  completed: { canceledAt: 'clear', completedAt: 'now', startedAt: 'leave' },
  inProgress: { canceledAt: 'clear', completedAt: 'clear', startedAt: 'now' },
  paused: { canceledAt: 'clear', completedAt: 'clear', startedAt: 'leave' },
  planned: { canceledAt: 'clear', completedAt: 'clear', startedAt: 'clear' },
};

function appendOrReplaceToday(
  history: ProgressHistoryEntry[],
  today: string,
  value: number,
): ProgressHistoryEntry[] {
  const last = history[history.length - 1];
  if (last?.t === today) {
    return [...history.slice(0, -1), { t: today, v: value }];
  }
  return [...history, { t: today, v: value }];
}

export interface ProjectCreateInput {
  color?: string;
  description?: string;
  icon?: string;
  id?: string;
  leadId?: string;
  memberIds?: string[];
  name: string;
  startDate?: string;
  startDateResolution?: string;
  statusType?: ProjectStatusType;
  targetDate?: string;
  targetDateResolution?: string;
  teamIds: string[];
}

export interface ProjectUpdateInput {
  color?: string;
  content?: string | null;
  description?: string;
  health?: string | null;
  icon?: string | null;
  leadId?: string | null;
  name?: string;
  priority?: number;
  startDate?: string | null;
  startDateResolution?: string | null;
  statusType?: ProjectStatusType;
  targetDate?: string | null;
  targetDateResolution?: string | null;
}

export interface ProjectMilestoneCreateInput {
  description?: string;
  id?: string;
  name: string;
  projectId: string;
  sortOrder?: number;
  targetDate?: string;
}

export interface ProjectMilestoneUpdateInput {
  description?: string;
  name?: string;
  sortOrder?: number;
  targetDate?: string | null;
}

export interface ProjectUpdateCreateInput {
  body: string;
  bodyData: object;
  health: string;
  id?: string;
  projectId: string;
  userId: string;
}

export interface ProjectUpdateUpdateInput {
  body?: string;
  bodyData?: object;
  health?: string;
}

const UPDATE_HEALTH_VALUES = new Set<string>(PROJECT_HEALTH_OPTIONS.map(o => o.value));

/**
 * A status update's free-form parts. `health` lands in a VarChar(20) and on the
 * project's own badge, so it is held to the values the form offers — plus the
 * empty string, which is the form's "not reporting a health this time".
 */
function assertValidProjectUpdate(input: {
  body?: string;
  bodyData?: object;
  health?: string;
}): void {
  const err = (msg: string) => new ProjectValidationError(msg);
  assertMaxLength(input.body, MAX_RICH_TEXT_LENGTH, err, 'body');
  if (input.bodyData !== undefined) {
    assertMaxLength(JSON.stringify(input.bodyData), MAX_RICH_TEXT_DATA_LENGTH, err, 'bodyData');
  }
  if (
    input.health !== undefined &&
    input.health !== '' &&
    !UPDATE_HEALTH_VALUES.has(input.health)
  ) {
    throw err(`health must be one of: ${[...UPDATE_HEALTH_VALUES].join(', ')}`);
  }
}

// Server-side cap on project description length — shares the app-wide
// rich-text cap (see ../lib/limits) so a malicious or buggy client can't
// push a multi-megabyte payload through project create/update.
function assertValidDescription(description: string | undefined): void {
  assertMaxLength(
    description,
    MAX_RICH_TEXT_LENGTH,
    msg => new ProjectValidationError(msg),
    'description',
  );
}

function assertValidRange(start: Date | null | undefined, target: Date | null | undefined): void {
  if (!isValidProjectRange(start?.toISOString(), target?.toISOString())) {
    throw new ProjectValidationError('targetDate must be on or after startDate');
  }
}

export class ProjectService {
  constructor(private prisma: PrismaClient) {}

  /**
   * `leadId` and `memberIds` are plain FKs to `users`, so without this a caller
   * could attach — and then read the name and email of — any user on the
   * platform, and an unknown id would surface as a 500.
   */
  private async assertUsersInOrg(orgId: string, userIds: readonly string[]): Promise<void> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) {
      return;
    }
    const members = ids.every(id => UUID_RE.test(id))
      ? await this.prisma.organizationMember.findMany({
          select: { userId: true },
          where: { organizationId: orgId, userId: { in: ids } },
        })
      : [];
    if (members.length !== ids.length) {
      throw new ProjectValidationError('Project lead and members must belong to this workspace');
    }
  }

  async create(orgId: string, creatorId: string, input: ProjectCreateInput): Promise<Project> {
    assertValidDescription(input.description);
    const startDate = input.startDate ? new Date(input.startDate) : undefined;
    const targetDate = input.targetDate ? new Date(input.targetDate) : undefined;
    assertValidRange(startDate, targetDate);
    await this.assertUsersInOrg(orgId, [
      ...(input.leadId ? [input.leadId] : []),
      ...(input.memberIds ?? []),
    ]);
    return this.prisma.$transaction(async tx => {
      const slugId = await this.generateUniqueSlugId(
        tx as unknown as PrismaClient,
        input.name,
        orgId,
      );

      const project = await tx.project.create({
        data: {
          color: input.color ?? '#6366f1',
          creatorId,
          description: input.description ?? '',
          icon: input.icon,
          id: input.id ?? undefined,
          leadId: input.leadId,
          name: input.name,
          organizationId: orgId,
          slugId,
          startDate,
          startDateResolution: input.startDateResolution,
          statusType: input.statusType ?? 'planned',
          targetDate,
          targetDateResolution: input.targetDateResolution,
        },
      });

      if (input.teamIds.length > 0) {
        await tx.projectTeam.createMany({
          data: input.teamIds.map(teamId => ({
            projectId: project.id,
            teamId,
          })),
          skipDuplicates: true,
        });
      }

      if (input.memberIds && input.memberIds.length > 0) {
        await tx.projectMember.createMany({
          data: input.memberIds.map(userId => ({
            projectId: project.id,
            userId,
          })),
          skipDuplicates: true,
        });
      }

      return project;
    });
  }

  async findById(id: string): Promise<Project | null> {
    return this.prisma.project.findUnique({ where: { id } });
  }

  async findByOrgId(
    orgId: string,
    includeArchived = false,
    filter?: { statusType?: ProjectStatusType; health?: string; leadId?: string },
    /** Only archived rows, most recently archived first — the Archived view's feed. */
    archivedOnly = false,
    /** Projects the caller may not know about — see `SyncVisibility`. */
    hiddenProjectIds: string[] = [],
  ): Promise<Project[]> {
    return this.prisma.project.findMany({
      orderBy: archivedOnly
        ? [{ archivedAt: 'desc' }, { id: 'asc' }]
        : [{ prioritySortOrder: 'desc' }, { createdAt: 'desc' }],
      where: {
        organizationId: orgId,
        trashed: false,
        ...(hiddenProjectIds.length > 0 ? { id: { notIn: hiddenProjectIds } } : {}),
        ...(archivedOnly
          ? { archivedAt: { not: null } }
          : includeArchived
            ? {}
            : { archivedAt: null }),
        ...(filter?.statusType ? { statusType: filter.statusType } : {}),
        ...(filter?.health ? { health: filter.health } : {}),
        ...(filter?.leadId ? { leadId: filter.leadId } : {}),
      },
    });
  }

  async update(id: string, input: ProjectUpdateInput): Promise<Project> {
    assertValidDescription(input.description);
    if (input.leadId || input.startDate || input.targetDate) {
      const current = await this.prisma.project.findUnique({
        select: { organizationId: true, startDate: true, targetDate: true },
        where: { id },
      });
      if (current) {
        if (input.startDate || input.targetDate) {
          // Either end may come from the row when the caller sends only one.
          const end = (value: string | null | undefined, stored: Date | null) =>
            value === undefined ? stored : value ? new Date(value) : null;
          assertValidRange(
            end(input.startDate, current.startDate),
            end(input.targetDate, current.targetDate),
          );
        }
        if (input.leadId) {
          await this.assertUsersInOrg(current.organizationId, [input.leadId]);
        }
      }
    }
    const data: Record<string, unknown> = {};

    if (input.name !== undefined) {
      data.name = input.name;
    }
    if (input.description !== undefined) {
      data.description = input.description;
    }
    if (input.content !== undefined) {
      data.content = input.content;
    }
    if (input.icon !== undefined) {
      data.icon = input.icon;
    }
    if (input.color !== undefined) {
      data.color = input.color;
    }
    if (input.priority !== undefined) {
      data.priority = input.priority;
    }
    if (input.startDateResolution !== undefined) {
      data.startDateResolution = input.startDateResolution;
    }
    if (input.targetDateResolution !== undefined) {
      data.targetDateResolution = input.targetDateResolution;
    }

    if (input.statusType !== undefined) {
      data.statusType = input.statusType;
      const transition = STATUS_TRANSITION_CLEARS[input.statusType];
      if (transition) {
        const now = new Date();
        const patch = applyStatusTransitionTimestamps(
          STATUS_TRANSITION_CLEARS,
          input.statusType,
          now,
        );
        let startedAt = patch.startedAt;
        const completedAt = patch.completedAt;
        const canceledAt = patch.canceledAt;
        // First-set semantics for startedAt: only stamp `now` on first
        // entry into `inProgress`, so a no-op re-save or a
        // paused → inProgress resume doesn't overwrite the original start.
        if (input.statusType === 'inProgress' && startedAt !== undefined) {
          const current = await this.prisma.project.findUnique({
            select: { startedAt: true },
            where: { id },
          });
          if (current?.startedAt) {
            startedAt = undefined;
          }
        }
        if (startedAt !== undefined) {
          data.startedAt = startedAt;
        }
        if (completedAt !== undefined) {
          data.completedAt = completedAt;
        }
        if (canceledAt !== undefined) {
          data.canceledAt = canceledAt;
        }
      }
    }

    if (input.health !== undefined) {
      data.health = input.health;
      data.healthUpdatedAt = new Date();
    }

    if ('leadId' in input) {
      data.leadId = input.leadId;
    }
    if ('startDate' in input) {
      data.startDate = input.startDate ? new Date(input.startDate) : null;
    }
    if ('targetDate' in input) {
      data.targetDate = input.targetDate ? new Date(input.targetDate) : null;
    }

    return this.prisma.project.update({
      data,
      where: { id },
    });
  }

  /** Toggle whether a project appears on the org's public roadmap. */
  async setRoadmapVisible(id: string, visible: boolean): Promise<Project> {
    return this.prisma.project.update({
      data: { roadmapVisible: visible },
      where: { id },
    });
  }

  async unarchive(id: string): Promise<Project> {
    return this.prisma.project.update({
      data: { archivedAt: null },
      where: { id },
    });
  }

  async archive(id: string): Promise<Project> {
    return this.prisma.project.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  async delete(id: string): Promise<Project> {
    return this.prisma.project.update({
      data: { archivedAt: new Date(), trashed: true },
      where: { id },
    });
  }

  async addTeam(projectId: string, teamId: string) {
    await this.prisma.projectTeam.createMany({
      data: [{ projectId, teamId }],
      skipDuplicates: true,
    });
  }

  async removeTeam(projectId: string, teamId: string) {
    return this.prisma.projectTeam.deleteMany({
      where: { projectId, teamId },
    });
  }

  async addMember(projectId: string, userId: string) {
    await this.prisma.projectMember.createMany({
      data: [{ projectId, userId }],
      skipDuplicates: true,
    });
  }

  async removeMember(projectId: string, userId: string) {
    return this.prisma.projectMember.deleteMany({
      where: { projectId, userId },
    });
  }

  async getTeams(projectId: string) {
    const relations = await this.prisma.projectTeam.findMany({
      include: { team: true },
      where: { projectId },
    });
    return relations.map(r => r.team);
  }

  async getMembers(projectId: string) {
    const relations = await this.prisma.projectMember.findMany({
      include: { user: true },
      where: { projectId },
    });
    return relations.map(r => r.user);
  }

  async getProgress(projectId: string): Promise<{ progress: number; scope: number }> {
    const [total, completed] = await Promise.all([
      this.prisma.issue.count({
        where: { archivedAt: null, projectId, trashed: false },
      }),
      this.prisma.issue.count({
        where: {
          archivedAt: null,
          completedAt: { not: null },
          projectId,
          trashed: false,
        },
      }),
    ]);
    return { progress: total > 0 ? completed / total : 0, scope: total };
  }

  /**
   * Batched form of `getProgress`, computing the exact same per-project
   * `{ progress, scope }` shape — identical row filter (`archivedAt: null`,
   * `trashed: false`, plus `completedAt: { not: null }` for the completed
   * half) — for every id in `projectIds` via two `groupBy` queries instead
   * of one `getProgress` round-trip (2 `issue.count` queries) per project.
   * Used by callers that need the rollup for many projects at once (e.g.
   * `InitiativeService`'s progress rollup), where the N+1 of per-project
   * calls would otherwise run on every initiative create-with-projects and
   * on every recompute cascade step.
   *
   * Projects with zero matching issues (or that otherwise don't appear in
   * either `groupBy` result) are given an explicit `{ progress: 0, scope: 0
   * }` entry so every requested id has an entry in the returned map —
   * matching `getProgress`'s own "total === 0 → progress 0" behavior.
   *
   * `scope` narrows which issues count. A number shown to a person must count
   * only the issues they can see (`issueVisibilityWhere`).
   */
  async getProgressBatch(
    projectIds: string[],
    scope: Prisma.IssueWhereInput = {},
  ): Promise<Map<string, { progress: number; scope: number }>> {
    const result = new Map<string, { progress: number; scope: number }>();
    if (projectIds.length === 0) {
      return result;
    }

    const [totals, completed] = await Promise.all([
      this.prisma.issue.groupBy({
        _count: true,
        by: ['projectId'],
        where: { ...scope, archivedAt: null, projectId: { in: projectIds }, trashed: false },
      }),
      this.prisma.issue.groupBy({
        _count: true,
        by: ['projectId'],
        where: {
          ...scope,
          archivedAt: null,
          completedAt: { not: null },
          projectId: { in: projectIds },
          trashed: false,
        },
      }),
    ]);

    const completedByProject = new Map<string, number>();
    for (const row of completed) {
      if (row.projectId) {
        completedByProject.set(row.projectId, row._count);
      }
    }
    for (const row of totals) {
      if (!row.projectId) {
        continue;
      }
      const total = row._count;
      const done = completedByProject.get(row.projectId) ?? 0;
      result.set(row.projectId, { progress: total > 0 ? done / total : 0, scope: total });
    }
    for (const id of projectIds) {
      if (!result.has(id)) {
        result.set(id, { progress: 0, scope: 0 });
      }
    }
    return result;
  }

  /**
   * Append today's progress snapshot to the project's history JSONB columns
   * if the most recent entry isn't already from today. Cheap to call on every
   * progress read — a same-day call short-circuits without a write.
   *
   * Each history array stores entries of the shape `{ t: 'YYYY-MM-DD', v: number }`,
   * one per UTC day: the FIRST progress read of each UTC day stamps that day's
   * value and subsequent reads return the cached numbers unchanged. Intra-day
   * deltas are not captured by design — the sparkline shows day-resolution
   * trend. Returns the (possibly freshly-stamped) arrays.
   */
  async recordProgressSnapshotIfStale(projectId: string): Promise<ProgressHistory> {
    const project = await this.prisma.project.findUnique({
      select: {
        completedIssueCountHistory: true,
        completedScopeHistory: true,
        issueCountHistory: true,
        scopeHistory: true,
      },
      where: { id: projectId },
    });
    const empty: ProgressHistoryEntry[] = [];
    const completedIssueCountHistory = parseHistory(project?.completedIssueCountHistory) ?? empty;
    const issueCountHistory = parseHistory(project?.issueCountHistory) ?? empty;
    const completedScopeHistory = parseHistory(project?.completedScopeHistory) ?? empty;
    const scopeHistory = parseHistory(project?.scopeHistory) ?? empty;

    const today = new Date().toISOString().slice(0, 10);
    const lastIssueCount = issueCountHistory[issueCountHistory.length - 1];
    if (lastIssueCount?.t === today) {
      // We already wrote today's snapshot; skip the recompute + write entirely.
      return {
        completedIssueCountHistory,
        completedScopeHistory,
        issueCountHistory,
        scopeHistory,
      };
    }

    // Aggregate scope (sum of estimate, treating null as 0) and completed scope
    // in two single round trips rather than per-issue.
    const [issueCount, completedIssueCount, scopeAgg, completedScopeAgg] = await Promise.all([
      this.prisma.issue.count({
        where: { archivedAt: null, projectId, trashed: false },
      }),
      this.prisma.issue.count({
        where: {
          archivedAt: null,
          completedAt: { not: null },
          projectId,
          trashed: false,
        },
      }),
      this.prisma.issue.aggregate({
        _sum: { estimate: true },
        where: { archivedAt: null, projectId, trashed: false },
      }),
      this.prisma.issue.aggregate({
        _sum: { estimate: true },
        where: {
          archivedAt: null,
          completedAt: { not: null },
          projectId,
          trashed: false,
        },
      }),
    ]);

    const next = {
      completedIssueCountHistory: appendOrReplaceToday(
        completedIssueCountHistory,
        today,
        completedIssueCount,
      ),
      completedScopeHistory: appendOrReplaceToday(
        completedScopeHistory,
        today,
        completedScopeAgg._sum.estimate ?? 0,
      ),
      issueCountHistory: appendOrReplaceToday(issueCountHistory, today, issueCount),
      scopeHistory: appendOrReplaceToday(scopeHistory, today, scopeAgg._sum.estimate ?? 0),
    };

    await this.prisma.project.update({
      data: next as unknown as Prisma.ProjectUpdateInput,
      where: { id: projectId },
    });
    return next;
  }

  /**
   * The progress history of `projectId` on `days`, counted over the issues in
   * `scope` only. Rebuilt from the issues' own dates, so it reads "as of the end
   * of that day" and never stores anything.
   */
  async recountProgressHistory(
    projectId: string,
    days: string[],
    scope: Prisma.IssueWhereInput,
  ): Promise<ProgressHistory> {
    const issues = await this.prisma.issue.findMany({
      select: { addedToProjectAt: true, completedAt: true, createdAt: true, estimate: true },
      where: { ...scope, archivedAt: null, projectId, trashed: false },
    });
    const byDay = (at: Date | null) => at?.toISOString().slice(0, 10);
    const rows = issues.map(i => ({
      added: byDay(i.addedToProjectAt ?? i.createdAt) as string,
      completed: byDay(i.completedAt),
      estimate: i.estimate ?? 0,
    }));
    const history: ProgressHistory = {
      completedIssueCountHistory: [],
      completedScopeHistory: [],
      issueCountHistory: [],
      scopeHistory: [],
    };
    for (const t of days) {
      const present = rows.filter(r => r.added <= t);
      const done = present.filter(r => r.completed !== undefined && r.completed <= t);
      const sum = (list: typeof rows) => list.reduce((n, r) => n + r.estimate, 0);
      history.completedIssueCountHistory.push({ t, v: done.length });
      history.completedScopeHistory.push({ t, v: sum(done) });
      history.issueCountHistory.push({ t, v: present.length });
      history.scopeHistory.push({ t, v: sum(present) });
    }
    return history;
  }

  // ─── Milestones ──────────────────────────────────────────────────────────────

  async createMilestone(input: ProjectMilestoneCreateInput): Promise<ProjectMilestone> {
    return this.prisma.projectMilestone.create({
      data: {
        description: input.description,
        id: input.id ?? undefined,
        name: input.name,
        projectId: input.projectId,
        sortOrder: input.sortOrder ?? 0,
        targetDate: input.targetDate ? new Date(input.targetDate) : undefined,
      },
    });
  }

  async findMilestoneById(id: string): Promise<ProjectMilestone | null> {
    return this.prisma.projectMilestone.findUnique({ where: { id } });
  }

  async getMilestones(projectId: string): Promise<ProjectMilestone[]> {
    return this.prisma.projectMilestone.findMany({
      orderBy: { sortOrder: 'asc' },
      where: { archivedAt: null, projectId },
    });
  }

  async updateMilestone(id: string, input: ProjectMilestoneUpdateInput): Promise<ProjectMilestone> {
    const data: Record<string, unknown> = {};
    if (input.name !== undefined) {
      data.name = input.name;
    }
    if (input.description !== undefined) {
      data.description = input.description;
    }
    if ('targetDate' in input) {
      data.targetDate = input.targetDate ? new Date(input.targetDate) : null;
    }
    if (input.sortOrder !== undefined) {
      data.sortOrder = input.sortOrder;
    }

    return this.prisma.projectMilestone.update({ data, where: { id } });
  }

  async deleteMilestone(id: string): Promise<ProjectMilestone> {
    return this.prisma.projectMilestone.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  // ─── Project Updates ─────────────────────────────────────────────────────────

  /**
   * Post a status update. When it reports a health, the project's own health
   * moves with it, and the updated `project` row is returned so the caller can
   * broadcast it — otherwise `project` is null.
   */
  async createProjectUpdate(
    input: ProjectUpdateCreateInput,
  ): Promise<{ project: Project | null; update: ProjectUpdate }> {
    assertValidProjectUpdate(input);
    return this.prisma.$transaction(async tx => {
      const update = await tx.projectUpdate.create({
        data: {
          body: input.body,
          bodyData: input.bodyData as object,
          health: input.health,
          id: input.id ?? undefined,
          projectId: input.projectId,
          reactionData: {},
          userId: input.userId,
        },
      });

      // Only when the author actually reported one. The form's "None" option
      // submits an empty string, meaning "I'm not reporting health this time";
      // writing it through would blank the project's health badge as a side
      // effect of posting an update.
      const project = input.health
        ? await tx.project.update({
            data: { health: input.health, healthUpdatedAt: new Date() },
            where: { id: input.projectId },
          })
        : null;

      return { project, update };
    });
  }

  async findProjectUpdateById(id: string): Promise<ProjectUpdate | null> {
    return this.prisma.projectUpdate.findUnique({ where: { id } });
  }

  async getProjectUpdates(projectId: string): Promise<ProjectUpdate[]> {
    return this.prisma.projectUpdate.findMany({
      orderBy: { createdAt: 'desc' },
      where: { archivedAt: null, projectId },
    });
  }

  async updateProjectUpdate(id: string, input: ProjectUpdateUpdateInput): Promise<ProjectUpdate> {
    assertValidProjectUpdate(input);
    const data: Record<string, unknown> = { editedAt: new Date() };
    if (input.body !== undefined) {
      data.body = input.body;
    }
    if (input.bodyData !== undefined) {
      data.bodyData = input.bodyData;
    }
    if (input.health !== undefined) {
      data.health = input.health;
    }

    return this.prisma.projectUpdate.update({ data, where: { id } });
  }

  async deleteProjectUpdate(id: string): Promise<ProjectUpdate> {
    return this.prisma.projectUpdate.update({
      data: { archivedAt: new Date() },
      where: { id },
    });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private async generateUniqueSlugId(
    prisma: PrismaClient,
    name: string,
    organizationId: string,
  ): Promise<string> {
    const base = name
      .toLowerCase()
      .trim()
      .replace(/[^\w\s-]/g, '')
      .replace(/\s+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '');

    const slug = base || 'project';

    const existing = await prisma.project.findFirst({
      where: { organizationId, slugId: slug },
    });

    if (!existing) {
      return slug;
    }

    // Retry with random suffix to avoid concurrent collisions
    for (let i = 0; i < 5; i++) {
      const suffix = Math.random().toString(36).slice(2, 6);
      const candidate = `${slug}-${suffix}`;
      const conflict = await prisma.project.findFirst({
        where: { organizationId, slugId: candidate },
      });
      if (!conflict) {
        return candidate;
      }
    }

    // Final fallback with timestamp + random
    return `${slug}-${Date.now().toString(36)}`;
  }
}

/** Input the server refuses: an over-long description, a reversed date range, or a user outside the workspace. */
export class ProjectValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectValidationError';
  }
}
