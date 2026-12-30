import { mergeHtml } from '@/lib/rich-text-merge';
import type {
  Issue,
  IssueLabel,
  IssueReaction,
  PrismaClient,
  WorkflowStateType,
} from '../../generated/prisma';
import { isAssignableUser } from '../lib/assignee';
import { buildGuestVisibilityWhere } from '../lib/issue-visibility';
import {
  assertMaxLength,
  DEFAULT_LIST_LIMIT,
  MAX_BULK_OPERATION,
  MAX_EMOJI_LENGTH,
  MAX_LIST_LIMIT,
  MAX_PRIORITY,
  MAX_RICH_TEXT_LENGTH,
  MIN_PRIORITY,
} from '../lib/limits';
import { clampLimit } from '../lib/pagination';
import { pickStateForTeamMove } from '../lib/team-move';
import type { SyncWriteClient } from './sync.service';

/**
 * An issue row before a write: every column but the Yjs blob, plus its labels.
 * Read under the row lock, so diffing it against the row the write returned
 * yields exactly what that write changed.
 */
export type IssueSnapshot = Omit<Issue, 'descriptionState'> & {
  labelAssignments: Array<{ labelId: string }>;
};
/** An issue row after a write. `labelAssignments` absent = labels not touched. */
export type IssueRow = Issue & { labelAssignments?: Array<{ labelId: string }> };
/** One issue a write touched. */
export interface IssueChange {
  after: IssueRow;
  before: IssueSnapshot;
}

const SNAPSHOT_QUERY = {
  include: { labelAssignments: { select: { labelId: true } } },
  omit: { descriptionState: true },
} as const;

/**
 * In-transaction hook invoked just before `create`/`update` return, while the
 * business-write transaction is still open. Lets the resolver persist the
 * SyncAction atomically with the issue write (via `sync.recordSyncAction(tx,
 * …)`) so a crash can never leave a row without its replication marker. The
 * resolver publishes the recorded action(s) to Redis AFTER the call resolves.
 */
export type IssueCreateTxHook = (tx: SyncWriteClient, issue: Issue) => Promise<void>;
export type IssueUpdateTxHook = (
  tx: SyncWriteClient,
  result: { issue: Issue; cascaded: Issue[] },
) => Promise<void>;
/**
 * Optional per-call controls for `update`. `authorize` runs INSIDE the write
 * transaction, after the issue row is locked and re-read, with the row's
 * current owner/team — throw to abort. The resolver's own authz read happens
 * before the transaction and can be stale by the time the lock is granted.
 */
export interface IssueUpdateOptions {
  authorize?: (current: IssueSnapshot) => Promise<void>;
  /** False leaves the team's auto-close parent / sub-issue rules out of it. */
  cascade?: boolean;
}
/**
 * Hook for single-row issue mutations (archive/unarchive/snooze/unsnooze/
 * delete). Receives the post-write row (for delete, the row as it was just
 * before removal) so the resolver can record the SyncAction inside the same
 * transaction. Publish happens after commit.
 */
export type IssueRowTxHook = (tx: SyncWriteClient, issue: Issue) => Promise<void>;
/** Hook for reaction add/remove — receives the affected reaction row id. */
export type IssueReactionTxHook = (
  tx: SyncWriteClient,
  reaction: { id: string } & Record<string, unknown>,
) => Promise<void>;
/** Hook for bulk update — receives every updated row, in input order. */
export type IssuesBulkTxHook = (tx: SyncWriteClient, issues: Issue[]) => Promise<void>;

export interface IssueCreateInput {
  assigneeId?: string;
  cycleId?: string;
  description?: string;
  dueDate?: string; // ISO date string YYYY-MM-DD
  estimate?: number;
  id?: string;
  labelIds?: string[];
  parentId?: string;
  priority?: number;
  projectId?: string;
  projectMilestoneId?: string;
  sortOrder?: number;
  startDate?: string; // ISO date string YYYY-MM-DD
  stateId?: string;
  teamId: string;
  title: string;
}

export interface IssueUpdateInput {
  /** Labels to add to the current set. Ignored when `labelIds` is given. */
  addLabelIds?: string[] | null;
  assigneeId?: string | null;
  cycleId?: string | null;
  description?: string;
  /** What `description` was edited from; merged when the stored text has moved on. */
  descriptionBase?: string | null;
  dueDate?: string | null;
  estimate?: number | null;
  /** Replaces the whole label set. */
  labelIds?: string[] | null;
  parentId?: string | null;
  priority?: number;
  prioritySortOrder?: number;
  projectId?: string | null;
  projectMilestoneId?: string | null;
  /** Labels to remove from the current set. Ignored when `labelIds` is given. */
  removeLabelIds?: string[] | null;
  sortOrder?: number;
  startDate?: string | null;
  stateId?: string;
  /** Move the issue to another team of the same organisation (new identifier). */
  teamId?: string;
  title?: string;
  trashed?: boolean;
}

export interface IssueFilter {
  assigneeId?: string | null;
  /**
   * Guest visibility scope. When set, the query is restricted to issues
   * the guest created OR is assigned to. The resolver layer derives this
   * from the caller's team_member_roles row; never set by the client.
   */
  guestUserId?: string;
  includeArchived?: boolean;
  /**
   * When false (default), snoozed issues that haven't woken up yet are
   * hidden from the result set — wakeup is computed at read-time as
   * `snoozedUntilAt IS NULL OR snoozedUntilAt <= now()`. Set true to
   * include snoozed issues (used by the "snoozed" view).
   */
  includeSnoozed?: boolean;
  priority?: number;
  stateId?: string;
  teamId?: string;
  trashed?: boolean;
}

// List-view queries omit the descriptionState YJS blob (see findMany/
// findByTeamId). Callers that need to render/edit the rich description
// re-fetch via findById / findByIdentifier.
export type IssueListRow = Omit<Issue, 'descriptionState'>;

// Server-side input caps. Title mirrors the column width (title is
// VarChar(1000) in the DB; 512 is a tighter app-level guard); description
// shares the app-wide rich-text cap (see ../lib/limits) so a malicious or
// buggy client can't push multi-megabyte payloads through the mutation
// path. Priority is clamped to the app's 0(none)-4(low) scale (see
// import.service.ts's PRIORITY_BY_NAME for the same range).
const MAX_TITLE_LENGTH = 512;

function assertValidTitle(title: string | undefined): void {
  if (title !== undefined && title.length > MAX_TITLE_LENGTH) {
    throw new IssueValidationError(`title must be ${MAX_TITLE_LENGTH} characters or fewer`);
  }
}

function assertValidDescription(
  description: string | null | undefined,
  field = 'description',
): void {
  assertMaxLength(description, MAX_RICH_TEXT_LENGTH, msg => new IssueValidationError(msg), field);
}

function assertValidPriority(priority: number | undefined): void {
  if (
    priority !== undefined &&
    (!Number.isInteger(priority) || priority < MIN_PRIORITY || priority > MAX_PRIORITY)
  ) {
    throw new IssueValidationError(
      `priority must be an integer between ${MIN_PRIORITY} and ${MAX_PRIORITY}`,
    );
  }
}

// A reaction emoji is client-supplied and gets stored + broadcast to every
// connected client verbatim — cap its length so a malicious/buggy client
// can't push an arbitrarily large string through this path (unlike
// title/description, there's no legitimate reason for this to be long).
function assertValidEmoji(emoji: string): void {
  if (emoji.length > MAX_EMOJI_LENGTH) {
    throw new IssueValidationError(`emoji must be ${MAX_EMOJI_LENGTH} characters or fewer`);
  }
}

/**
 * References supplied on create/update/bulkUpdate that point at another
 * entity by id (parent issue, project, cycle, milestone, assignee). Every
 * one of these was previously written unvalidated — only `stateId` was
 * checked against the team. A member of team A could set an issue's
 * parentId/projectId/cycleId/projectMilestoneId to another ORG's row id
 * (cross-tenant injection) or assign an issue to a user with no
 * relationship to the org at all. `validateReferences` closes that hole.
 */
interface IssueReferenceInput {
  assigneeId?: string | null;
  cycleId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  projectMilestoneId?: string | null;
}

export interface IssuePage {
  nodes: IssueListRow[];
  pageInfo: {
    hasNextPage: boolean;
    hasPreviousPage: boolean;
    startCursor: string | null;
    endCursor: string | null;
  };
  totalCount: number;
}

/**
 * True when a project change that names no milestone would leave the issue
 * pointing at a milestone of the project it is leaving.
 */
function orphansMilestone(
  input: IssueUpdateInput,
  current: { projectId: string | null; projectMilestoneId: string | null },
): boolean {
  return (
    input.projectId !== undefined &&
    input.projectMilestoneId === undefined &&
    input.projectId !== current.projectId &&
    current.projectMilestoneId != null
  );
}

/**
 * The labels of `wanted` that may actually sit on `issue`, in order. Ids missing
 * from `byId` (unknown, or another org's) and new labels of a different team are
 * dropped silently: a stale id should not fail the write, but it must never
 * become attachable. Labels under one group parent behave as
 * radio buttons, so only the last one listed survives.
 */
function effectiveLabelIds(
  wanted: string[],
  byId: ReadonlyMap<string, { id: string; parentId: string | null; teamId: string | null }>,
  issue: { labelIds: string[]; teamId: string },
): string[] {
  const lastInGroup = new Map<string, string>();
  const usable = [...new Set(wanted)].filter(id => {
    const label = byId.get(id);
    if (!label) {
      return false;
    }
    if (label.teamId != null && label.teamId !== issue.teamId && !issue.labelIds.includes(id)) {
      return false;
    }
    if (label.parentId) {
      lastInGroup.set(label.parentId, id);
    }
    return true;
  });
  return usable.filter(id => {
    const parentId = byId.get(id)?.parentId;
    return !parentId || lastInGroup.get(parentId) === id;
  });
}

/** Upper bound on how far up a parent chain the cycle check walks. */
const MAX_PARENT_DEPTH = 200;

export class IssueService {
  constructor(private prisma: PrismaClient) {}

  async create(
    orgId: string,
    creatorId: string,
    input: IssueCreateInput,
    txHook?: IssueCreateTxHook,
  ): Promise<Issue> {
    assertValidTitle(input.title);
    assertValidDescription(input.description);
    assertValidPriority(input.priority);

    return this.prisma.$transaction(async tx => {
      // Atomically increment issueCount and use it as the issue number
      const team = await tx.team.update({
        data: { issueCount: { increment: 1 } },
        where: { id: input.teamId },
      });
      const number = team.issueCount;
      const identifier = `${team.key}-${number}`;

      // Caller-supplied stateId must belong to the same team — otherwise
      // a member of team A could create an issue in team A but with team
      // B's workflow state, breaking team isolation. Mirrors the same
      // check the triage service applies on accept.
      let explicitStateType: string | null = null;
      if (input.stateId) {
        const state = await tx.workflowState.findFirst({
          select: { teamId: true, type: true },
          where: { archivedAt: null, id: input.stateId },
        });
        if (!state || state.teamId !== input.teamId) {
          throw new IssueInvalidStateError();
        }
        explicitStateType = state.type;
      }

      // Triage routing: issues created on a triage-enabled team without an
      // explicit stateId go to the team's triage state, not the default. The
      // triage state was seeded at team creation (see TeamService) and lives
      // ahead of the default backlog state in `position`.
      let triageStateId: string | null = null;
      if (!input.stateId && team.triageEnabled) {
        const triageState = await tx.workflowState.findFirst({
          select: { id: true },
          where: { archivedAt: null, teamId: input.teamId, type: 'triage' },
        });
        triageStateId = triageState?.id ?? null;
      }

      // If no stateId supplied, fall back to triage (if applicable) then to
      // the team's defaultIssueStateId.
      const stateId = input.stateId ?? triageStateId ?? team.defaultIssueStateId;
      if (!stateId) {
        throw new IssueStateRequiredError();
      }
      const enteringTriage = stateId === triageStateId;

      // The team's default state can itself be a started/completed/canceled
      // state; stamp from the type of whatever state was actually resolved.
      if (explicitStateType === null && !enteringTriage) {
        const resolved = await tx.workflowState.findFirst({
          select: { type: true },
          where: { id: stateId },
        });
        explicitStateType = resolved?.type ?? null;
      }

      // Property inheritance: a child created from a parent inherits the
      // parent's project and cycle when the caller does not supply them.
      // Keeps parent/child work grouped by default without forcing a
      // policy (caller can still pass explicit values to opt out).
      let inheritedProjectId = input.projectId;
      let inheritedProjectMilestoneId = input.projectMilestoneId;
      let inheritedCycleId = input.cycleId;
      if (input.parentId) {
        const parent = await tx.issue.findUnique({
          select: {
            cycleId: true,
            organizationId: true,
            projectId: true,
            projectMilestoneId: true,
            teamId: true,
          },
          where: { id: input.parentId },
        });
        // A parentId must resolve to an issue in the SAME org — otherwise a
        // caller could point a new issue's parentId at another org's issue
        // (cross-tenant reference injection) and, as a side effect, inherit
        // that org's project/cycle/milestone onto this issue.
        if (!parent || parent.organizationId !== orgId) {
          throw new IssueInvalidReferenceError('parentId');
        }
        if (inheritedProjectId === undefined) {
          inheritedProjectId = parent.projectId ?? undefined;
        }
        if (
          inheritedProjectMilestoneId === undefined &&
          // Only inherit the milestone if we're also on the parent's project
          inheritedProjectId === parent.projectId
        ) {
          inheritedProjectMilestoneId = parent.projectMilestoneId ?? undefined;
        }
        // A cycle belongs to one team, so it is only inheritable within it.
        if (inheritedCycleId === undefined && parent.teamId === input.teamId) {
          inheritedCycleId = parent.cycleId ?? undefined;
        }
      }

      // Validate every other cross-entity reference (post-inheritance, so
      // inherited values are checked too) belongs to this org — and, for
      // cycleId, to this issue's team.
      await this.validateReferences(tx, orgId, [input.teamId], {
        assigneeId: input.assigneeId,
        cycleId: inheritedCycleId,
        projectId: inheritedProjectId,
        projectMilestoneId: inheritedProjectMilestoneId,
      });

      const issue = await tx.issue.create({
        data: {
          addedToCycleAt: inheritedCycleId ? new Date() : undefined,
          addedToProjectAt: inheritedProjectId ? new Date() : undefined,
          assigneeId: input.assigneeId,
          // An issue created straight into a terminal state (an import, a
          // backfill) must carry the lifecycle stamp `update()` would have
          // set on the transition; otherwise progress and burndown count it
          // as not done until something re-touches it.
          canceledAt: explicitStateType === 'canceled' ? new Date() : undefined,
          completedAt: explicitStateType === 'completed' ? new Date() : undefined,
          creatorId,
          cycleId: inheritedCycleId,
          description: input.description,
          dueDate: input.dueDate ? new Date(input.dueDate) : undefined,
          estimate: input.estimate,
          id: input.id ?? undefined,
          identifier,
          number,
          organizationId: orgId,
          parentId: input.parentId,
          priority: input.priority ?? 0,
          projectId: inheritedProjectId,
          projectMilestoneId: inheritedProjectMilestoneId,
          sortOrder: input.sortOrder ?? 0,
          startDate: input.startDate ? new Date(input.startDate) : undefined,
          startedAt: explicitStateType === 'started' ? new Date() : undefined,
          startedTriageAt: enteringTriage ? new Date() : undefined,
          stateId,
          teamId: input.teamId,
          title: input.title,
        },
      });

      // Attached so the SyncAction carries the labels; without them the row
      // reaches every other client unlabelled (see `update()`).
      const labels = await this.applyLabels(
        tx,
        orgId,
        [{ id: issue.id, labelIds: [], teamId: issue.teamId }],
        { labelIds: input.labelIds },
      );
      const withLabels = {
        ...issue,
        labelAssignments: (labels.get(issue.id) ?? []).map(labelId => ({ labelId })),
      };

      // Persist the SyncAction inside this transaction (atomic with the issue
      // write). Publish happens in the resolver after commit.
      await txHook?.(tx, withLabels);

      return withLabels;
    });
  }

  /**
   * The issue a previous `create` call with this client-supplied id produced,
   * or null. Scoped to the same org AND creator so another user's (or org's)
   * id can never be read back through a replay.
   */
  async findOwnCreate(orgId: string, creatorId: string, id: string): Promise<Issue | null> {
    return this.prisma.issue.findFirst({
      where: { creatorId, id, organizationId: orgId },
    });
  }

  async findById(id: string): Promise<Issue | null> {
    return this.prisma.issue.findUnique({
      include: { labelAssignments: { include: { label: true } } },
      where: { id },
    });
  }

  /**
   * Team keys are unique only within an org (and only among non-archived
   * teams). Without `organizationId` in the where clause, two orgs that
   * both happen to use team key `BUG` could return each other's `BUG-1` —
   * not a data leak (resolvers re-check `organizationId`) but the caller's
   * own issue would be unreachable when another org claims the same key
   * first in the index.
   */
  async findByIdentifier(orgId: string, identifier: string): Promise<Issue | null> {
    return this.prisma.issue.findFirst({
      include: { labelAssignments: { include: { label: true } } },
      where: {
        OR: [{ identifier }, { previousIdentifiers: { has: identifier } }],
        organizationId: orgId,
      },
    });
  }

  async findMany(
    orgId: string,
    filter: IssueFilter,
    pagination: {
      first?: number;
      after?: string;
      last?: number;
      before?: string;
    },
    includeArchived = false,
  ): Promise<IssuePage> {
    const where = this.buildWhere(orgId, filter, includeArchived);
    // Clamp to MAX_LIST_LIMIT — previously unclamped, so a client-supplied
    // `first`/`last` could force an unbounded fetch (see sibling resolvers,
    // which all clamp their `limit` args the same way).
    const take = clampLimit(
      pagination.first ?? pagination.last,
      MAX_LIST_LIMIT,
      DEFAULT_LIST_LIMIT,
    );
    const cursorId = pagination.after ?? pagination.before;
    // Forward pagination (first/after, or the no-args default) fetches one
    // extra row so hasNextPage reflects whether more rows actually exist
    // past this page — the old `issues.length === take` heuristic
    // over-reported hasNextPage whenever the remaining set happened to be
    // exactly `take` long (the common "last page" case). Backward
    // pagination (last/before) keeps the previous heuristic; Prisma's
    // negative-take + cursor semantics make an equivalent over-fetch
    // trickier to slice correctly, and `last`/`before` isn't exercised by
    // any current caller.
    const overFetchForward = !pagination.last;

    const [rawIssues, totalCount] = await Promise.all([
      this.prisma.issue.findMany({
        cursor: cursorId ? { id: cursorId } : undefined,
        include: { labelAssignments: { include: { label: true } } },
        // descriptionState is a YJS binary blob used only by the detail
        // panel's collaborative editor; it's not exposed in the GraphQL
        // Issue type. Loading it for every row on a list page is pure
        // over-fetch. findById keeps it.
        omit: { descriptionState: true },
        // sortOrder defaults to 0 for every issue, so ordering by it alone
        // is nondeterministic among ties — a cursor page could skip or
        // repeat rows across requests. `id` is a stable, unique tiebreak.
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
        skip: cursorId ? 1 : 0,
        take: pagination.last ? -take : overFetchForward ? take + 1 : take,
        where,
      }),
      this.prisma.issue.count({ where }),
    ]);

    const hasMore = overFetchForward && rawIssues.length > take;
    const issues = hasMore ? rawIssues.slice(0, take) : rawIssues;

    const startCursor = issues[0]?.id ?? null;
    const endCursor = issues[issues.length - 1]?.id ?? null;

    return {
      nodes: issues,
      pageInfo: {
        endCursor,
        // `hasMore` already folds in `overFetchForward` (true whenever we're
        // not doing backward/`last` pagination), so it's the correct signal
        // on its own — gating it on `!!pagination.first` additionally caused
        // the common no-args default (take=50, forward direction) to always
        // report `false` even when a 51st row was over-fetched, silently
        // dropping rows past page 1 for any caller that omits `first`.
        hasNextPage: hasMore,
        hasPreviousPage: !!pagination.last && rawIssues.length === take,
        startCursor,
      },
      totalCount,
    };
  }

  async findByTeamId(
    teamId: string,
    includeArchived = false,
    guestUserId?: string,
  ): Promise<IssueListRow[]> {
    // Guest visibility + snooze-hide, mirroring Cycle.issues/Project.issues/
    // Issue.children — without this, Team.issues was a backdoor around the
    // top-level `issues` query's guest scoping and snooze filter.
    const ands: Array<Record<string, unknown>> = [IssueService.snoozeHideClause()];
    if (guestUserId) {
      // See buildGuestVisibilityWhere's doc comment: this query is already
      // pinned to `teamId` below, so passing `[teamId]` as the escape-hatch
      // list collapses the shared predicate to plain creator-or-assignee —
      // identical to the restriction this branch applied before extraction.
      ands.push(buildGuestVisibilityWhere({ guestTeamIds: [teamId], userId: guestUserId }));
    }
    return this.prisma.issue.findMany({
      include: { labelAssignments: { include: { label: true } } },
      // See findMany: descriptionState is never rendered in lists.
      omit: { descriptionState: true },
      orderBy: { sortOrder: 'asc' },
      where: {
        AND: ands,
        archivedAt: includeArchived ? undefined : null,
        teamId,
        trashed: false,
      },
    });
  }

  /**
   * Returns the updated issue plus any cascaded sibling/parent/child issues
   * the auto-close rules touched. Cascades run inside the same transaction
   * as the primary update so a crash mid-cascade cannot leave the tree in
   * an inconsistent state (and remote clients see all changes or none).
   * The caller is responsible for emitting one SyncAction per `cascaded`
   * entry so remote clients can reflect the cascade in real time.
   */
  async update(
    id: string,
    input: IssueUpdateInput,
    txHook?: IssueUpdateTxHook,
    opts: IssueUpdateOptions = {},
  ): Promise<{
    cascaded: Issue[];
    /** The issue first, then each cascaded row. */
    changes: IssueChange[];
    droppedLabelNames: string[];
    issue: Issue;
  }> {
    assertValidTitle(input.title);
    assertValidDescription(input.description);
    assertValidDescription(input.descriptionBase, 'descriptionBase');
    assertValidPriority(input.priority);

    const data: Parameters<PrismaClient['issue']['update']>[0]['data'] = {};

    if (input.title !== undefined) {
      data.title = input.title;
    }
    if (input.description !== undefined) {
      data.description = input.description;
    }
    if (input.stateId !== undefined) {
      data.stateId = input.stateId;
    }
    if ('assigneeId' in input) {
      data.assigneeId = input.assigneeId;
    }
    if (input.priority !== undefined) {
      data.priority = input.priority;
    }
    if ('estimate' in input) {
      data.estimate = input.estimate;
    }
    if ('dueDate' in input) {
      data.dueDate = input.dueDate ? new Date(input.dueDate) : null;
    }
    if ('startDate' in input) {
      data.startDate = input.startDate ? new Date(input.startDate) : null;
    }
    if ('parentId' in input) {
      data.parentId = input.parentId;
    }
    if (input.sortOrder !== undefined) {
      data.sortOrder = input.sortOrder;
    }
    if (input.prioritySortOrder !== undefined) {
      data.prioritySortOrder = input.prioritySortOrder;
    }
    if (input.trashed !== undefined) {
      data.trashed = input.trashed;
    }
    if ('projectId' in input) {
      // addedToProjectAt is stamped inside the transaction, once the current
      // row is known — see the membership-stamp block there.
      data.projectId = input.projectId;
    }
    if ('projectMilestoneId' in input) {
      data.projectMilestoneId = input.projectMilestoneId;
    }
    if ('cycleId' in input) {
      data.cycleId = input.cycleId;
    }

    return this.prisma.$transaction(async tx => {
      // Lock order, always: org parent advisory lock -> issue row -> team row.
      // The advisory lock goes first (not after the team-row increment, as it
      // used to) because a cascade later in this transaction updates OTHER
      // issue rows: a transaction that already holds one of them and then
      // waits for the advisory lock would otherwise deadlock with this one.
      if (input.parentId) {
        const owner = await tx.issue.findUnique({
          select: { organizationId: true },
          where: { id },
        });
        if (!owner) {
          throw new IssueNotFoundError();
        }
        await this.lockParentWrites(tx, owner.organizationId);
      }
      // Row lock BEFORE the read below: without it two concurrent updates both
      // read the same pre-image, so a team move and a stateId write validated
      // against the old team interleave into an issue in team B carrying team
      // A's workflow state — and authz computed from a stale `teamId` admits a
      // writer who is not in the issue's (new) team. The loser blocks here and
      // then reads the winner's committed row (READ COMMITTED).
      await tx.$queryRaw`SELECT id FROM issues WHERE id = ${id}::uuid FOR UPDATE`;
      // Fetch the current row once, up front — needed both for the stateId/
      // team check below AND to validate every other cross-entity reference
      // (parentId/projectId/cycleId/projectMilestoneId/assigneeId) against
      // THIS issue's org/team, not the caller-supplied `id` alone.
      const existing = await tx.issue.findUnique({ ...SNAPSHOT_QUERY, where: { id } });
      if (!existing) {
        throw new IssueNotFoundError();
      }
      // Authorization against the row as it is NOW, under the lock — the
      // resolver's pre-transaction read can be stale by the time we get here.
      await opts.authorize?.(existing);

      // Membership stamps: set when the issue JOINS a cycle/project, cleared
      // when it leaves, and left alone when the id is merely resent (the
      // context submenu sends the current cycle; a drag between columns may
      // carry it too). Re-stamping an unchanged membership to "now" would make
      // the issue look added mid-cycle, inflating scope creep and bending the
      // burndown (cycle-stats.ts).
      if ('projectId' in input && (input.projectId ?? null) !== existing.projectId) {
        data.addedToProjectAt = input.projectId ? new Date() : null;
      }
      if ('cycleId' in input && (input.cycleId ?? null) !== existing.cycleId) {
        data.addedToCycleAt = input.cycleId ? new Date() : null;
      }

      if (typeof input.description === 'string' && typeof input.descriptionBase === 'string') {
        data.description = mergeHtml(
          input.descriptionBase,
          input.description,
          existing.description ?? '',
        );
      }

      if (orphansMilestone(input, existing)) {
        data.projectMilestoneId = null;
      }

      // Team move: allocate the next number in the target team, remember the
      // old identifier (so old links keep resolving) and re-home the workflow
      // state. A cycle belongs to one team, so it never travels with the issue.
      let effectiveTeamId = existing.teamId;
      let nextStateId = input.stateId;
      let isTeamMove = false;
      let existingStateType: string | null = null;
      if (input.teamId !== undefined && input.teamId !== existing.teamId) {
        isTeamMove = true;
        // An archived team is read-only history; nothing may be moved into it.
        const target = await tx.team.findFirst({
          select: { id: true },
          where: { archivedAt: null, id: input.teamId, organizationId: existing.organizationId },
        });
        if (!target) {
          throw new IssueInvalidReferenceError('teamId');
        }
        // Sub-issues would be stranded in the old team (their identifiers,
        // states and cycle all belong to it). Moving a tree is not supported;
        // refuse rather than leave a cross-team hierarchy half-moved.
        const childCount = await tx.issue.count({
          where: { archivedAt: null, parentId: id },
        });
        if (childCount > 0) {
          throw new IssueValidationError(
            'This issue has sub-issues. Move or detach them before moving the issue to another team.',
          );
        }
        const moved = await tx.team.update({
          data: { issueCount: { increment: 1 } },
          where: { id: input.teamId },
        });
        effectiveTeamId = input.teamId;
        data.teamId = input.teamId;
        data.number = moved.issueCount;
        data.identifier = `${moved.key}-${moved.issueCount}`;
        data.previousIdentifiers = { push: existing.identifier };
        const currentState = await tx.workflowState.findUnique({
          select: { type: true },
          where: { id: existing.stateId },
        });
        existingStateType = currentState?.type ?? null;
        if (!('cycleId' in input)) {
          data.cycleId = null;
          data.addedToCycleAt = null;
        }
        if (nextStateId === undefined) {
          nextStateId = await this.resolveStateForTeamMove(
            tx,
            existing.stateId,
            input.teamId,
            moved.defaultIssueStateId,
          );
          data.stateId = nextStateId;
        }
      }

      // Validate stateId belongs to the same team as the issue. Create
      // already does this; the update path must too, or a member can move
      // their issue into another team's workflow state.
      // Also stamp lifecycle timestamps so analytics (lead/cycle time,
      // throughput) and the project progress rollup stay accurate
      // regardless of how the state transition is initiated (user,
      // automation, GitHub PR merge).
      // Captured from the new-state read below so the auto-close cascade can
      // gate on it without a second workflowState fetch — see the cascade block.
      let newStateType: string | null = null;
      if (nextStateId !== undefined) {
        const state = await tx.workflowState.findFirst({
          select: { teamId: true, type: true },
          where: { archivedAt: null, id: nextStateId },
        });
        if (!state || state.teamId !== effectiveTeamId) {
          throw new IssueInvalidStateError();
        }
        newStateType = state.type;
        // A team move remaps the state id even when the workflow position is
        // unchanged (same TYPE in the new team). That is not a transition:
        // keep startedAt/completedAt/canceledAt or cycle-time analytics are
        // re-stamped to "now" by a mere re-home.
        const isTransition =
          nextStateId !== existing.stateId && !(isTeamMove && state.type === existingStateType);
        if (isTransition) {
          const now = new Date();
          // First-set semantics for startedAt/completedAt/canceledAt:
          // stamp on transition into the matching category, clear when
          // moving back out of it. Mirrors the cascade path
          // (maybeCloseParentTx / maybeCloseChildrenTx) so user-initiated
          // and cascaded transitions converge on the same shape.
          data.startedAt =
            state.type === 'started' && !existing.startedAt ? now : existing.startedAt;
          // Done -> Released (both `completed`), or one canceled state to
          // another, is not a second completion: keep the first stamp so
          // lead/cycle time and throughput are not re-dated. The prior type is
          // only looked up when there is a stamp that could be kept.
          const terminalStamp =
            state.type === 'completed'
              ? existing.completedAt
              : state.type === 'canceled'
                ? existing.canceledAt
                : null;
          if (terminalStamp && existingStateType === null) {
            const currentState = await tx.workflowState.findUnique({
              select: { type: true },
              where: { id: existing.stateId },
            });
            existingStateType = currentState?.type ?? null;
          }
          const keptStamp = existingStateType === state.type ? terminalStamp : null;
          data.completedAt = state.type === 'completed' ? (keptStamp ?? now) : null;
          data.canceledAt = state.type === 'canceled' ? (keptStamp ?? now) : null;
        }
      }

      // Cross-org / cross-team reference validation — see `create()` for
      // the full rationale. Falsy values (undefined = unchanged, null =
      // clearing the reference) are skipped by validateReferences itself.
      // `existing.projectId` is passed as the milestone-consistency fallback
      // so an update that touches ONLY projectMilestoneId (no projectId in
      // the same call) is still validated against the issue's actual
      // current project, not skipped outright.
      await this.validateReferences(
        tx,
        existing.organizationId,
        [effectiveTeamId],
        {
          assigneeId: input.assigneeId,
          cycleId: input.cycleId,
          parentId: input.parentId,
          projectId: input.projectId,
          projectMilestoneId: input.projectMilestoneId,
        },
        existing.projectId,
      );
      if (input.parentId) {
        // The org parent lock was taken at the top of the transaction: the
        // cycle check below is a read-then-write that READ COMMITTED does not
        // protect, so two concurrent opposite re-parents would each pass it.
        await this.assertNoParentCycle(tx, [id], input.parentId);
      }

      const issue = await tx.issue.update({ data, where: { id } });

      await this.applyLabels(
        tx,
        existing.organizationId,
        [
          {
            id,
            labelIds: (existing.labelAssignments ?? []).map(a => a.labelId),
            teamId: effectiveTeamId,
          },
        ],
        input,
      );

      // Related data that is scoped to the OLD team must not follow the issue.
      const droppedLabelNames: string[] = [];
      let customFieldValues: Awaited<ReturnType<typeof tx.customFieldValue.findMany>> | undefined;
      if (isTeamMove) {
        const stale = await tx.issueLabelAssignment.findMany({
          select: { label: { select: { name: true, teamId: true } }, labelId: true },
          where: { issueId: id },
        });
        const staleLabels = (stale ?? []).filter(
          a => a.label.teamId != null && a.label.teamId !== effectiveTeamId,
        );
        if (staleLabels.length > 0) {
          await tx.issueLabelAssignment.deleteMany({
            where: { issueId: id, labelId: { in: staleLabels.map(a => a.labelId) } },
          });
          droppedLabelNames.push(...staleLabels.map(a => a.label.name));
        }
        await tx.customFieldValue.deleteMany({
          where: {
            definition: { AND: [{ teamId: { not: null } }, { teamId: { not: effectiveTeamId } }] },
            issueId: id,
          },
        });
        // Always ship the surviving set, not only when something was dropped. A
        // viewer who GAINS visibility through this move receives the issue row
        // for the first time and has no values for it; the row's value set
        // replaces whatever they hold, so existing viewers are unaffected.
        // (Comments, reactions and attachments are not in the offline cache —
        // the client fetches them over GraphQL when the issue is opened, under
        // the same visibility rules, so they need no backfill.)
        customFieldValues = await tx.customFieldValue.findMany({ where: { issueId: id } });
      }

      const cascades: IssueChange[] = [];
      // Both cascades can only fire when the issue's NEW state is terminal:
      // `maybeCloseParentTx` needs this child to have just become done (a
      // non-terminal move leaves `allDone` false), and `maybeCloseChildrenTx`
      // only acts when the parent itself moved to completed/canceled. So skip
      // the team-flag read entirely for the common non-terminal transition
      // (e.g. → started) — it can't cascade regardless of the team flags.
      if (opts.cascade !== false && (newStateType === 'completed' || newStateType === 'canceled')) {
        const team = await tx.team.findUnique({
          select: {
            autoCloseChildIssues: true,
            autoCloseParentIssues: true,
          },
          where: { id: issue.teamId },
        });

        if (team?.autoCloseParentIssues && issue.parentId) {
          const closedParent = await this.maybeCloseParentTx(tx, issue.parentId, issue.teamId);
          if (closedParent) {
            cascades.push(closedParent);
          }
        }

        if (team?.autoCloseChildIssues) {
          cascades.push(...(await this.maybeCloseChildrenTx(tx, issue.id, newStateType)));
        }
      }

      // Attach the issue's label set so the SyncAction payload carries it.
      // The client's apply is a whole-object replace that derives `labelIds`
      // from `labelAssignments`; a payload without them resets the issue's
      // labels to [] on every connected client — and persists that to Dexie.
      const withLabels = {
        ...issue,
        ...(customFieldValues ? { customFieldValues } : {}),
        // Lets sync visibility filtering tell a viewer who just lost sight of
        // the issue (private/guest destination) to delete their stale copy.
        ...(isTeamMove ? { movedFromTeamId: existing.teamId } : {}),
        labelAssignments: await tx.issueLabelAssignment.findMany({
          select: { labelId: true },
          where: { issueId: id },
        }),
      };

      // Persist SyncAction(s) for the issue + any cascaded rows inside this
      // transaction so the markers can't survive a rollback of the writes.
      const cascaded = cascades.map(c => c.after);
      await txHook?.(tx, { cascaded, issue: withLabels });

      return {
        cascaded,
        changes: [{ after: withLabels, before: existing }, ...cascades],
        droppedLabelNames,
        issue: withLabels,
      };
    });
  }

  async archive(id: string, txHook?: IssueRowTxHook): Promise<Issue> {
    return this.prisma.$transaction(async tx => {
      const issue = await tx.issue.update({
        data: { archivedAt: new Date() },
        where: { id },
      });
      await txHook?.(tx, issue);
      return issue;
    });
  }

  async unarchive(id: string, txHook?: IssueRowTxHook): Promise<Issue> {
    return this.prisma.$transaction(async tx => {
      const issue = await tx.issue.update({
        // A later manual archive must not count as an automatic one.
        data: { archivedAt: null, autoArchivedAt: null },
        where: { id },
      });
      await txHook?.(tx, issue);
      return issue;
    });
  }

  async delete(id: string, txHook?: IssueRowTxHook): Promise<Issue> {
    return this.prisma.$transaction(async tx => {
      const issue = await tx.issue.delete({ where: { id } });
      // Pass the just-deleted row so the resolver can record a 'D' SyncAction
      // (with null data) atomically with the delete.
      await txHook?.(tx, issue);
      return issue;
    });
  }

  /**
   * Snooze an issue until `until`. The `snoozed_until_at` / `snoozed_by_id`
   * columns already exist on the issue row — this method just sets them.
   * List/board queries hide snoozed issues that haven't woken up yet
   * (the SnoozedIssues view in IssueFilter); waking up is purely a
   * function of `now() >= snoozedUntilAt`, no background job needed.
   */
  async snooze(id: string, userId: string, until: Date, txHook?: IssueRowTxHook): Promise<Issue> {
    return this.prisma.$transaction(async tx => {
      const issue = await tx.issue.update({
        data: { snoozedById: userId, snoozedUntilAt: until },
        where: { id },
      });
      await txHook?.(tx, issue);
      return issue;
    });
  }

  async unsnooze(id: string, txHook?: IssueRowTxHook): Promise<Issue> {
    return this.prisma.$transaction(async tx => {
      const issue = await tx.issue.update({
        data: { snoozedById: null, snoozedUntilAt: null },
        where: { id },
      });
      await txHook?.(tx, issue);
      return issue;
    });
  }

  /**
   * Apply the same `IssueUpdateInput` to every id in `ids`, all inside a
   * single transaction so a partial failure rolls back. The auto-close
   * cascade is intentionally skipped here — bulk operations are typically
   * a manual reorganisation (move 50 issues into a project, change
   * priority on a backlog batch) and running cascades per row would
   * silently transition unrelated parents/children. Caller emits one
   * SyncAction per row from the returned array.
   *
   * Returns the updated rows (and their before/after pairs) in input order; throws if any id doesn't
   * belong to the issuer's team (caller pre-checks team membership).
   */
  async bulkUpdate(
    orgId: string,
    ids: string[],
    input: IssueUpdateInput,
    txHook?: IssuesBulkTxHook,
  ): Promise<{ changes: IssueChange[]; issues: Issue[] }> {
    if (ids.length === 0) {
      return { changes: [], issues: [] };
    }
    // Hard cap on bulk size so a runaway client can't take a request slot
    // for minutes. 200 matches Linear's UI cap for the bulk toolbar.
    if (ids.length > MAX_BULK_OPERATION) {
      throw new IssueBulkLimitExceededError();
    }
    assertValidTitle(input.title);
    assertValidDescription(input.description);
    assertValidPriority(input.priority);
    if (input.teamId !== undefined) {
      // A move allocates a per-issue number and remaps the state, so it goes
      // through update() one row at a time.
      throw new IssueValidationError('teamId cannot be changed in a bulk update');
    }

    const data: Parameters<PrismaClient['issue']['update']>[0]['data'] = {};
    if (input.title !== undefined) {
      data.title = input.title;
    }
    if (input.description !== undefined) {
      data.description = input.description;
    }
    if (input.stateId !== undefined) {
      data.stateId = input.stateId;
    }
    if ('assigneeId' in input) {
      data.assigneeId = input.assigneeId;
    }
    if (input.priority !== undefined) {
      data.priority = input.priority;
    }
    if ('estimate' in input) {
      data.estimate = input.estimate;
    }
    if ('dueDate' in input) {
      data.dueDate = input.dueDate ? new Date(input.dueDate) : null;
    }
    if ('startDate' in input) {
      data.startDate = input.startDate ? new Date(input.startDate) : null;
    }
    if (input.trashed !== undefined) {
      data.trashed = input.trashed;
    }
    if ('projectId' in input) {
      // addedToProjectAt/addedToCycleAt are stamped per changed row inside the
      // transaction — see the membership-stamp block there.
      data.projectId = input.projectId;
    }
    if ('projectMilestoneId' in input) {
      data.projectMilestoneId = input.projectMilestoneId;
    }
    if ('cycleId' in input) {
      data.cycleId = input.cycleId;
    }
    if ('parentId' in input) {
      data.parentId = input.parentId;
    }
    if (input.sortOrder !== undefined) {
      data.sortOrder = input.sortOrder;
    }
    if (input.prioritySortOrder !== undefined) {
      data.prioritySortOrder = input.prioritySortOrder;
    }

    return this.prisma.$transaction(async tx => {
      // Same lock order as update(): org parent lock, then the issue rows (in
      // id order, so two overlapping batches cannot deadlock). The snapshot
      // below is what labels are merged into and history is diffed against,
      // so it must not move before the write.
      if (input.parentId) {
        await this.lockParentWrites(tx, orgId);
      }
      await tx.$queryRaw`SELECT id FROM issues WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
      // Verify every id belongs to the org before touching anything. A row
      // count mismatch means at least one id is cross-tenant or missing —
      // either way, abort the whole batch. The lifecycle-timestamp stamping
      // below also needs it to tell which rows are actually transitioning.
      const claim = await tx.issue.findMany({
        ...SNAPSHOT_QUERY,
        where: { id: { in: ids }, organizationId: orgId },
      });
      if (claim.length !== ids.length) {
        throw new IssueNotFoundError();
      }

      // stateId validation: if a target state was supplied, every issue
      // must belong to a team that owns that state. Mixing teams in a
      // single bulk state change is a no-op the caller must prevent.
      let targetState: { teamId: string; type: string } | null = null;
      if (input.stateId !== undefined) {
        const state = await tx.workflowState.findFirst({
          select: { teamId: true, type: true },
          where: { archivedAt: null, id: input.stateId },
        });
        if (!state) {
          throw new IssueInvalidStateError();
        }
        if (claim.some(c => c.teamId !== state.teamId)) {
          throw new IssueInvalidStateError();
        }
        targetState = state;
      }

      // Cross-org / cross-team reference validation — same rule as
      // create()/update(). cycleId is checked against every distinct team
      // represented in the batch (a single cycle can't span teams).
      const teamIds = Array.from(new Set(claim.map(c => c.teamId)));
      await this.validateReferences(tx, orgId, teamIds, {
        assigneeId: input.assigneeId,
        cycleId: input.cycleId,
        parentId: input.parentId,
        projectId: input.projectId,
        projectMilestoneId: input.projectMilestoneId,
      });
      if (input.parentId) {
        await this.assertNoParentCycle(tx, ids, input.parentId);
      }

      await this.applyLabels(
        tx,
        orgId,
        claim.map(c => ({
          id: c.id,
          labelIds: (c.labelAssignments ?? []).map(a => a.labelId),
          teamId: c.teamId,
        })),
        input,
      );

      const orphaned = claim.filter(c => orphansMilestone(input, c)).map(c => c.id);
      if (orphaned.length > 0) {
        await tx.issue.updateMany({
          data: { projectMilestoneId: null },
          where: { id: { in: orphaned }, organizationId: orgId },
        });
      }

      if (targetState) {
        // Replicate update()'s first-set / clear-on-leave lifecycle-
        // timestamp semantics for a bulk stateId change. Only rows actually
        // transitioning into the target state get startedAt/completedAt/
        // canceledAt touched — issues already sitting at that state must
        // not have their historical completedAt/canceledAt clobbered with
        // `now` just because they were swept up in the same batch.
        const now = new Date();
        const byId = new Map(claim.map(c => [c.id, c]));
        const transitioning = ids.filter(rowId => byId.get(rowId)?.stateId !== input.stateId);
        const nonTransitioning = ids.filter(rowId => !transitioning.includes(rowId));

        if (nonTransitioning.length > 0) {
          await tx.issue.updateMany({
            data,
            where: { id: { in: nonTransitioning }, organizationId: orgId },
          });
        }

        if (transitioning.length > 0) {
          const clearBase = {
            canceledAt: targetState.type === 'canceled' ? now : null,
            completedAt: targetState.type === 'completed' ? now : null,
          };
          // Rows moving between two states of the SAME terminal type (Done ->
          // Released) keep their first completion/cancellation stamp, as in
          // update(). Prior types are only read for rows that carry a stamp.
          const targetType = targetState.type;
          const stampKey =
            targetType === 'completed'
              ? 'completedAt'
              : targetType === 'canceled'
                ? 'canceledAt'
                : null;
          let keepsStamp: string[] = [];
          if (stampKey) {
            const stamped = transitioning.filter(rowId => byId.get(rowId)?.[stampKey]);
            if (stamped.length > 0) {
              const priorStates = await tx.workflowState.findMany({
                select: { id: true, type: true },
                where: {
                  id: { in: [...new Set(stamped.flatMap(r => byId.get(r)?.stateId ?? []))] },
                },
              });
              const sameType = new Set(
                (priorStates ?? []).filter(s => s.type === targetType).map(s => s.id),
              );
              keepsStamp = stamped.filter(rowId => sameType.has(byId.get(rowId)?.stateId ?? ''));
            }
            if (keepsStamp.length > 0) {
              const { [stampKey]: _kept, ...clearOther } = clearBase;
              await tx.issue.updateMany({
                data: { ...data, ...clearOther },
                where: { id: { in: keepsStamp }, organizationId: orgId },
              });
            }
          }
          const stampStarted = targetState.type === 'started';
          const needsStartedStamp = stampStarted
            ? transitioning.filter(rowId => !byId.get(rowId)?.startedAt)
            : [];
          const noStartedStamp = transitioning.filter(
            rowId => !needsStartedStamp.includes(rowId) && !keepsStamp.includes(rowId),
          );

          if (noStartedStamp.length > 0) {
            await tx.issue.updateMany({
              data: { ...data, ...clearBase },
              where: { id: { in: noStartedStamp }, organizationId: orgId },
            });
          }
          if (needsStartedStamp.length > 0) {
            await tx.issue.updateMany({
              data: { ...data, ...clearBase, startedAt: now },
              where: { id: { in: needsStartedStamp }, organizationId: orgId },
            });
          }
        }
      } else {
        await tx.issue.updateMany({
          data,
          where: { id: { in: ids }, organizationId: orgId },
        });
      }

      // Membership stamps, only for the rows whose cycle/project actually
      // changes — a bulk "set cycle" over a selection that is partly in that
      // cycle already must not re-date the rows that were (see update()).
      const nextCycleId = input.cycleId ?? null;
      const cycleChanged =
        'cycleId' in input ? claim.filter(c => c.cycleId !== nextCycleId).map(c => c.id) : [];
      if (cycleChanged.length > 0) {
        await tx.issue.updateMany({
          data: { addedToCycleAt: nextCycleId ? new Date() : null },
          where: { id: { in: cycleChanged }, organizationId: orgId },
        });
      }
      const nextProjectId = input.projectId ?? null;
      const projectChanged =
        'projectId' in input ? claim.filter(c => c.projectId !== nextProjectId).map(c => c.id) : [];
      if (projectChanged.length > 0) {
        await tx.issue.updateMany({
          data: { addedToProjectAt: nextProjectId ? new Date() : null },
          where: { id: { in: projectChanged }, organizationId: orgId },
        });
      }

      // Re-read so the caller can emit one SyncAction per updated row.
      // Ordered by input position so the SyncAction sequence is deterministic.
      // Labels ride along so the SyncAction payload carries them (see update()).
      const updated = await tx.issue.findMany({
        include: SNAPSHOT_QUERY.include,
        where: { id: { in: ids } },
      });
      const byId = new Map(updated.map(u => [u.id, u]));
      const before = new Map(claim.map(c => [c.id, c]));
      const changes = ids.flatMap((id): IssueChange[] => {
        const after = byId.get(id);
        const prior = before.get(id);
        return after && prior ? [{ after, before: prior }] : [];
      });
      const ordered = changes.map(c => c.after);

      // Record one SyncAction per row inside this transaction so the markers
      // can't outlive a rollback of the batch. Publish happens after commit.
      await txHook?.(tx, ordered);

      return { changes, issues: ordered };
    });
  }

  /** Active issues currently scoped to a cycle, ordered for list display. */
  async findActiveByCycleId(cycleId: string): Promise<IssueListRow[]> {
    return this.prisma.issue.findMany({
      omit: { descriptionState: true },
      orderBy: { sortOrder: 'asc' },
      // Hide snoozed-not-yet-woken issues here too, for consistency with
      // the top-level `issues` query. Relation resolvers (Cycle.issues,
      // Project.issues, etc.) read this method so the predicate has to
      // live at the service layer, not duplicated per resolver.
      where: {
        archivedAt: null,
        cycleId,
        trashed: false,
        ...IssueService.snoozeHideClause(),
      },
    });
  }

  /**
   * Where-fragment that hides snoozed-not-yet-woken issues. Returns
   * `{ OR: [...] }` so it composes via spread into any where object.
   * Centralised so relation resolvers (Project.issues, Cycle.issues,
   * Issue.children) and the main query stay in sync — there's exactly
   * one definition of "what counts as snoozed".
   */
  static snoozeHideClause(): { OR: Array<Record<string, unknown>> } {
    return {
      OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: new Date() } }],
    };
  }

  /** Fetch a set of issues by id, scoped to a single org. Used by the cycle
   *  rollover broadcast to ship one SyncAction per moved issue. */
  async findByIdsInOrg(ids: string[], orgId: string): Promise<Issue[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.prisma.issue.findMany({
      where: { id: { in: ids }, organizationId: orgId },
    });
  }

  async getLabels(issueId: string): Promise<IssueLabel[]> {
    const assignments = await this.prisma.issueLabelAssignment.findMany({
      include: { label: true },
      where: { issueId },
    });
    return assignments.map(a => a.label);
  }

  /**
   * First state of `type` in each team, by board position. A parent and its
   * children may sit in different teams, and a state id only means something
   * on its own team's board.
   */
  private async firstStateByTeam(
    tx: Pick<PrismaClient, 'workflowState'>,
    teamIds: string[],
    type: WorkflowStateType,
  ): Promise<Map<string, string>> {
    const states = await tx.workflowState.findMany({
      orderBy: { position: 'asc' },
      select: { id: true, teamId: true },
      where: { archivedAt: null, teamId: { in: [...new Set(teamIds)] }, type },
    });
    const byTeam = new Map<string, string>();
    for (const state of states) {
      if (!byTeam.has(state.teamId)) {
        byTeam.set(state.teamId, state.id);
      }
    }
    return byTeam;
  }

  private async maybeCloseParentTx(
    tx: Pick<PrismaClient, '$queryRaw' | 'issue' | 'workflowState'>,
    parentId: string,
    childTeamId: string,
  ): Promise<IssueChange | null> {
    // Two last siblings closing at once would each count the other as open and
    // leave the parent open for good; whoever waits here sees the winner's
    // committed state below. NO KEY, so it does not block creating a sub-issue
    // (which takes a KEY SHARE lock on the parent through the foreign key).
    await tx.$queryRaw`SELECT id FROM issues WHERE id = ${parentId}::uuid FOR NO KEY UPDATE`;
    // Get all non-archived children of this parent
    const siblings = await tx.issue.findMany({
      select: { state: { select: { type: true } } },
      where: { archivedAt: null, parentId, trashed: false },
    });
    if (siblings.length === 0) {
      return null;
    }

    // Check if all are completed or cancelled
    const allDone = siblings.every(
      s => s.state.type === 'completed' || s.state.type === 'canceled',
    );
    if (!allDone) {
      return null;
    }

    // Get parent, check it's not already done
    const parent = await tx.issue.findUnique({
      include: { ...SNAPSHOT_QUERY.include, state: { select: { type: true } } },
      omit: SNAPSHOT_QUERY.omit,
      where: { id: parentId },
    });
    if (!parent || parent.state.type === 'completed' || parent.state.type === 'canceled') {
      return null;
    }
    // The cascade is switched on by the CHILD's team and runs on the child
    // writer's authority. Linking a parent only needs the parent to be visible,
    // so a parent in another team may be one this writer cannot edit — and that
    // team never opted in. Cross-team parents are left for their own team.
    if (parent.teamId !== childTeamId) {
      return null;
    }

    const stateId = (await this.firstStateByTeam(tx, [parent.teamId], 'completed')).get(
      parent.teamId,
    );
    if (!stateId) {
      return null;
    }

    const { state: _state, ...before } = parent;
    const after = await tx.issue.update({
      data: { completedAt: new Date(), stateId },
      where: { id: parentId },
    });
    return { after, before };
  }

  /**
   * Cascade the parent's newly-completed / -canceled state down to any open
   * children. Fires only when `team.autoCloseChildIssues` is enabled. A child
   * whose team has no state of that type is left alone.
   */
  private async maybeCloseChildrenTx(
    tx: Pick<PrismaClient, 'issue' | 'workflowState'>,
    parentId: string,
    parentStateType: Extract<WorkflowStateType, 'canceled' | 'completed'>,
  ): Promise<IssueChange[]> {
    const children = await tx.issue.findMany({
      include: { ...SNAPSHOT_QUERY.include, state: { select: { type: true } } },
      omit: SNAPSHOT_QUERY.omit,
      where: { archivedAt: null, parentId, trashed: false },
    });
    const openChildren = children.filter(
      c => c.state.type !== 'completed' && c.state.type !== 'canceled',
    );
    if (openChildren.length === 0) {
      return [];
    }

    const targetByTeam = await this.firstStateByTeam(
      tx,
      openChildren.map(c => c.teamId),
      parentStateType,
    );
    const now = new Date();
    const stamp = parentStateType === 'completed' ? { completedAt: now } : { canceledAt: now };
    const changes: IssueChange[] = [];
    for (const [teamId, stateId] of targetByTeam) {
      const inTeam = openChildren.filter(c => c.teamId === teamId);
      await tx.issue.updateMany({
        data: { stateId, ...stamp },
        where: { id: { in: inTeam.map(c => c.id) } },
      });
      // Synthesize the post-update rows from what was just written instead of
      // re-reading. `updatedAt` is set by Prisma on the write, so it has to be
      // set here too or remote clients would show a stale "Updated 2 days ago".
      for (const { state: _state, ...before } of inTeam) {
        changes.push({
          after: { ...before, ...stamp, stateId, updatedAt: now } as IssueRow,
          before,
        });
      }
    }
    return changes;
  }

  /**
   * Write a label change to a batch of issues and return each issue's resulting
   * label ids. `labelIds` replaces the set; otherwise `addLabelIds` /
   * `removeLabelIds` edit each issue's own set. A fixed number of statements
   * however many issues there are.
   */
  private async applyLabels(
    tx: Pick<PrismaClient, 'issueLabel' | 'issueLabelAssignment'>,
    orgId: string,
    issues: ReadonlyArray<{ id: string; labelIds: string[]; teamId: string }>,
    input: Pick<IssueUpdateInput, 'addLabelIds' | 'labelIds' | 'removeLabelIds'>,
  ): Promise<Map<string, string[]>> {
    const result = new Map(issues.map(i => [i.id, i.labelIds]));
    const replace = input.labelIds ?? null;
    const add = input.addLabelIds ?? [];
    const remove = new Set(input.removeLabelIds ?? []);
    if (replace === null && add.length === 0 && remove.size === 0) {
      return result;
    }

    const wantedFor = (current: string[]) =>
      replace ?? [...current.filter(id => !remove.has(id) && !add.includes(id)), ...add];
    const mentioned = [...new Set(issues.flatMap(i => wantedFor(i.labelIds)))];
    const labels =
      mentioned.length > 0
        ? await tx.issueLabel.findMany({
            select: { id: true, organizationId: true, parentId: true, teamId: true },
            where: { id: { in: mentioned } },
          })
        : [];
    const byId = new Map(labels.filter(l => l.organizationId === orgId).map(l => [l.id, l]));

    const removed: Array<{ issueId: string; labelId: { in: string[] } }> = [];
    const added: Array<{ issueId: string; labelId: string }> = [];
    for (const issue of issues) {
      const next = effectiveLabelIds(wantedFor(issue.labelIds), byId, issue);
      const gone = issue.labelIds.filter(id => !next.includes(id));
      if (gone.length > 0) {
        removed.push({ issueId: issue.id, labelId: { in: gone } });
      }
      for (const labelId of next) {
        if (!issue.labelIds.includes(labelId)) {
          added.push({ issueId: issue.id, labelId });
        }
      }
      result.set(issue.id, next);
    }
    if (removed.length > 0) {
      await tx.issueLabelAssignment.deleteMany({ where: { OR: removed } });
    }
    if (added.length > 0) {
      await tx.issueLabelAssignment.createMany({ data: added, skipDuplicates: true });
    }
    return result;
  }

  /**
   * Validates that every provided cross-entity reference belongs to `orgId`
   * (and, for cycleId, to every team in `teamIds`). Falsy values (undefined
   * = "no change"/"not provided", null = "clear the reference") are
   * skipped — there's nothing to look up. Throws IssueInvalidReferenceError
   * on any mismatch. Shared by create()/update()/bulkUpdate() so the three
   * write paths can't drift out of sync on which references get checked.
   *
   * `currentProjectId` is the milestone-consistency fallback: when a call
   * sets `projectMilestoneId` WITHOUT also passing `projectId` (e.g. an
   * update that only touches the milestone), there's no explicit projectId
   * in `refs` to validate the milestone against, so a same-org milestone
   * belonging to a completely different project could otherwise attach
   * silently. Only `update()` has a "current" project to fall back to
   * (fetched from the existing row); `create()`/`bulkUpdate()` pass nothing,
   * which means a milestone with no explicit project reference at all is
   * rejected outright — a milestone can't float free of a project.
   */
  /**
   * Transaction-scoped advisory lock serialising parent-link writes for one
   * org. `assertNoParentCycle` is check-then-write; without this two
   * concurrent opposite re-parents both pass the check and form a loop.
   * Released automatically at commit/rollback.
   */
  private async lockParentWrites(tx: Pick<PrismaClient, '$queryRaw'>, orgId: string) {
    await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(hashtextextended(${`issue-parent:${orgId}`}, 0))) AS l`;
  }

  /**
   * Reject a parent link that would make an issue its own ancestor: the new
   * parent must not be one of `ids`, nor sit below one of them. Walks up from
   * the proposed parent (bounded, and stops on an already-seen row so a
   * pre-existing loop cannot hang the request).
   */
  private async assertNoParentCycle(
    tx: Pick<PrismaClient, 'issue'>,
    ids: string[],
    parentId: string,
  ): Promise<void> {
    const moving = new Set(ids);
    const seen = new Set<string>();
    let cursor: string | null = parentId;
    while (cursor && !seen.has(cursor) && seen.size < MAX_PARENT_DEPTH) {
      if (moving.has(cursor)) {
        throw new IssueValidationError(
          cursor === parentId && ids.includes(parentId)
            ? 'An issue cannot be its own parent'
            : 'An issue cannot be a sub-issue of its own descendant',
        );
      }
      seen.add(cursor);
      const row: { parentId: string | null } | null = await tx.issue.findUnique({
        select: { parentId: true },
        where: { id: cursor },
      });
      cursor = row?.parentId ?? null;
    }
    // Ran out of budget with the chain still climbing: we cannot prove the new
    // parent is not below `ids`, so refuse instead of silently admitting a
    // possible loop (a 203-deep chain used to pass this check).
    if (cursor && !seen.has(cursor) && seen.size >= MAX_PARENT_DEPTH) {
      throw new IssueValidationError(
        `Issue hierarchy is deeper than ${MAX_PARENT_DEPTH} levels; cannot verify the new parent is safe`,
      );
    }
  }

  /**
   * Pick the workflow state an issue lands in when it moves to another team:
   * the same-named state if the target has one, else the first state of the
   * same type, else the target's default.
   */
  private async resolveStateForTeamMove(
    tx: Pick<PrismaClient, 'workflowState'>,
    currentStateId: string,
    targetTeamId: string,
    targetDefaultStateId: string | null,
  ): Promise<string> {
    const current = await tx.workflowState.findUnique({
      select: { name: true, type: true },
      where: { id: currentStateId },
    });
    const candidates = await tx.workflowState.findMany({
      orderBy: { position: 'asc' },
      select: { id: true, name: true, type: true },
      where: { archivedAt: null, teamId: targetTeamId },
    });
    const resolved = pickStateForTeamMove(current, candidates, targetDefaultStateId)?.id;
    if (!resolved) {
      throw new IssueStateRequiredError();
    }
    return resolved;
  }

  private async validateReferences(
    tx: Pick<
      PrismaClient,
      'cycle' | 'issue' | 'organizationMember' | 'project' | 'projectMilestone'
    >,
    orgId: string,
    teamIds: string[],
    refs: IssueReferenceInput,
    currentProjectId?: string | null,
  ): Promise<void> {
    if (refs.parentId) {
      const parent = await tx.issue.findUnique({
        select: { organizationId: true },
        where: { id: refs.parentId },
      });
      if (!parent || parent.organizationId !== orgId) {
        throw new IssueInvalidReferenceError('parentId');
      }
    }

    if (refs.projectId) {
      const project = await tx.project.findUnique({
        select: { organizationId: true },
        where: { id: refs.projectId },
      });
      if (!project || project.organizationId !== orgId) {
        throw new IssueInvalidReferenceError('projectId');
      }
    }

    if (refs.cycleId) {
      const cycle = await tx.cycle.findUnique({
        select: { organizationId: true, teamId: true },
        where: { id: refs.cycleId },
      });
      if (
        !cycle ||
        cycle.organizationId !== orgId ||
        teamIds.some(teamId => teamId !== cycle.teamId)
      ) {
        throw new IssueInvalidReferenceError('cycleId');
      }
    }

    if (refs.projectMilestoneId) {
      const milestone = await tx.projectMilestone.findUnique({
        select: { project: { select: { organizationId: true } }, projectId: true },
        where: { id: refs.projectMilestoneId },
      });
      if (!milestone || milestone.project.organizationId !== orgId) {
        throw new IssueInvalidReferenceError('projectMilestoneId');
      }
      // The milestone must belong to the issue's actual project. Prefer an
      // explicit projectId supplied in this same call; otherwise fall back
      // to the caller-supplied "current" project (update() only). Neither
      // present means there's nothing to validate consistency against, so
      // reject rather than silently accepting an unrelated milestone.
      const expectedProjectId = refs.projectId !== undefined ? refs.projectId : currentProjectId;
      if (!expectedProjectId || milestone.projectId !== expectedProjectId) {
        throw new IssueInvalidReferenceError('projectMilestoneId');
      }
    }

    if (refs.assigneeId && !(await isAssignableUser(tx, orgId, refs.assigneeId))) {
      throw new IssueInvalidReferenceError('assigneeId');
    }
  }

  private buildWhere(orgId: string, filter: IssueFilter, includeArchived: boolean) {
    const where: Record<string, unknown> = {
      organizationId: orgId,
      trashed: filter.trashed ?? false,
    };

    if (!includeArchived) {
      where.archivedAt = null;
    }

    if (filter.teamId) {
      where.teamId = filter.teamId;
    }
    if (filter.stateId) {
      where.stateId = filter.stateId;
    }
    if (filter.priority !== undefined) {
      where.priority = filter.priority;
    }

    if ('assigneeId' in filter) {
      where.assigneeId = filter.assigneeId;
    }

    // Multi-predicate filters collide on a single `where.OR` slot, so we
    // combine them under AND. Today this matters for two filters:
    //   * guest visibility (creator-or-assignee)
    //   * snooze hiding (snoozedUntilAt IS NULL OR <= now)
    // Each is added as its own AND clause with an internal OR.
    const ands: Array<Record<string, unknown>> = [];

    if (filter.guestUserId) {
      // guestUserId is only ever set by the `issues` resolver, which always
      // pairs it with a required filter.teamId (the guest's own team) — so,
      // as in findByTeamId above, passing `[filter.teamId]` as the
      // escape-hatch list collapses the shared predicate to plain
      // creator-or-assignee, matching the restriction this branch applied
      // before extraction.
      ands.push(
        buildGuestVisibilityWhere({
          guestTeamIds: filter.teamId ? [filter.teamId] : [],
          userId: filter.guestUserId,
        }),
      );
    }

    if (!filter.includeSnoozed) {
      ands.push({
        OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: new Date() } }],
      });
    }

    if (ands.length > 0) {
      where.AND = ands;
    }

    return where;
  }

  async addReaction(
    issueId: string,
    userId: string,
    emoji: string,
    txHook?: IssueReactionTxHook,
  ): Promise<IssueReaction & { user: unknown }> {
    assertValidEmoji(emoji);
    const existing = await this.prisma.issue.findUnique({
      where: { id: issueId },
    });
    if (!existing) {
      throw new IssueNotFoundError();
    }

    return this.prisma.$transaction(async tx => {
      const reaction = await tx.issueReaction.upsert({
        create: { emoji, issueId, userId },
        include: { user: true },
        update: {},
        where: { issueId_userId_emoji: { emoji, issueId, userId } },
      });
      await txHook?.(tx, reaction as unknown as { id: string } & Record<string, unknown>);
      return reaction as unknown as IssueReaction & { user: unknown };
    });
  }

  async removeReaction(
    issueId: string,
    userId: string,
    emoji: string,
    txHook?: IssueReactionTxHook,
  ): Promise<{ id: string }> {
    const reaction = await this.prisma.issueReaction.findUnique({
      where: { issueId_userId_emoji: { emoji, issueId, userId } },
    });
    if (!reaction) {
      throw new IssueReactionNotFoundError();
    }

    return this.prisma.$transaction(async tx => {
      await tx.issueReaction.delete({
        where: { id: reaction.id },
      });
      await txHook?.(tx, reaction as unknown as { id: string } & Record<string, unknown>);
      return { id: reaction.id };
    });
  }

  async listReactions(issueId: string): Promise<Array<IssueReaction & { user: unknown }>> {
    return this.prisma.issueReaction.findMany({
      include: { user: true },
      orderBy: { createdAt: 'asc' },
      where: { issueId },
    }) as unknown as Array<IssueReaction & { user: unknown }>;
  }
}

export class IssueNotFoundError extends Error {
  constructor() {
    super('Issue not found');
    this.name = 'IssueNotFoundError';
  }
}

export class IssueReactionNotFoundError extends Error {
  constructor() {
    super('Reaction not found');
    this.name = 'IssueReactionNotFoundError';
  }
}

export class IssueStateRequiredError extends Error {
  constructor() {
    super('No workflow state found for the team. Please set a default state.');
    this.name = 'IssueStateRequiredError';
  }
}

export class IssueInvalidStateError extends Error {
  constructor() {
    super('Workflow state must belong to the same team as the issue');
    this.name = 'IssueInvalidStateError';
  }
}

export class IssueBulkLimitExceededError extends Error {
  constructor() {
    super(`Bulk update is capped at ${MAX_BULK_OPERATION} issues per request`);
    this.name = 'IssueBulkLimitExceededError';
  }
}

/** A caller-supplied parentId/projectId/cycleId/projectMilestoneId/assigneeId
 *  does not resolve inside the issue's own organization (or, for cycleId,
 *  team) — cross-tenant / cross-team reference injection. */
export class IssueInvalidReferenceError extends Error {
  constructor(field: string) {
    super(`${field} does not resolve to a valid reference in this organization`);
    this.name = 'IssueInvalidReferenceError';
  }
}

/** A title/description/priority value violates the server-side input caps. */
export class IssueValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssueValidationError';
  }
}
