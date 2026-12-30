import type { Issue, IssueRelation, PrismaClient } from '../../generated/prisma';
import { isAssignableUser } from '../lib/assignee';
import { type AutomationDeps, AutomationService } from './automation.service';
import type { IssueChange, IssueUpdateInput } from './issue.service';
import type { IssueUpdateDeps } from './issue-update';
import type { SyncActionRow } from './sync.service';

/**
 * TriageService manages the inbound issue triage queue.
 *
 * Triage-enabled teams have a dedicated `triage` workflow state seeded at
 * team creation (see TeamService.seedDefaultStates). Issues created on a
 * triage-enabled team without an explicit state default to that triage
 * state and are surfaced in the team's triage queue until accepted,
 * declined, snoozed, or marked as duplicate.
 *
 * Lifecycle timestamps:
 *   - `startedTriageAt`: set when an issue first enters the triage state
 *   - `triagedAt`:       set when an issue exits triage (accept/decline/duplicate)
 *
 * Snoozing reuses the existing `snoozedUntilAt` field — the queue filter
 * hides snoozed issues until that timestamp has passed.
 */
/** How long after a decision it can still be undone with `revert`. */
export const TRIAGE_REVERT_WINDOW_MS = 5 * 60 * 1000;

/**
 * What a triage decision writes through: the ordinary issue update path, so the
 * caller can hand `changes` to `runIssueUpdateEffects` and a decision owes the
 * same history, notifications, webhooks and automations as any state change.
 */
export type TriageWriteDeps = Pick<IssueUpdateDeps, 'issue' | 'sync'>;

export interface TriageDecision {
  changes: IssueChange[];
  issue: Issue;
  /** Already recorded and published; the last one is the newest. */
  syncActions: SyncActionRow[];
}

/**
 * The rules engine for one triage decision, whose edits `revert` can still see
 * past. An edit to an issue nobody has touched since the decision keeps
 * `updatedAt === triagedAt`, so only a person's edit ends the undo. The check and
 * the pin share the update's row lock and transaction: a person's edit that lands
 * first is never masked, one that lands later bumps `updatedAt` as usual.
 *
 * As in the decision itself, a rule closing the issue closes no parent or
 * sub-issue, because `revert` restores only this issue.
 */
export function triageDecisionAutomation(
  prisma: PrismaClient,
  // Listed one by one: passing `ctx.services` along would hand the engine its own
  // `automation`, and rules would start triggering rules.
  { comment, issue, issueActivity, notification, sync, webhook }: AutomationDeps,
  decided: Pick<Issue, 'id' | 'triagedAt'>,
): AutomationService {
  const { id: decidedId, triagedAt } = decided;
  const update: AutomationDeps['issue']['update'] = (id, input, txHook, opts) => {
    let untouched = false;
    return issue.update(
      id,
      input,
      async (client, written) => {
        if (untouched && triagedAt) {
          const tx = client as unknown as Pick<PrismaClient, 'issue'>;
          await tx.issue.update({
            data: { updatedAt: triagedAt },
            select: { id: true },
            where: { id },
          });
          // Before the hook below, which records this row as the SyncAction.
          written.issue.updatedAt = triagedAt;
        }
        await txHook?.(client, written);
      },
      {
        ...opts,
        authorize: async current => {
          await opts?.authorize?.(current);
          untouched =
            id === decidedId &&
            triagedAt !== null &&
            current.triagedAt?.getTime() === triagedAt.getTime() &&
            current.updatedAt.getTime() === triagedAt.getTime();
        },
        cascade: false,
      },
    );
  };
  return new AutomationService(prisma, {
    comment,
    issue: { update },
    issueActivity,
    notification,
    sync,
    webhook,
  });
}

export class TriageService {
  constructor(private prisma: PrismaClient) {}

  /** Find the triage workflow state for a team, or null if triage is disabled. */
  async findTriageState(teamId: string): Promise<{ id: string } | null> {
    return this.prisma.workflowState.findFirst({
      select: { id: true },
      where: { archivedAt: null, teamId, type: 'triage' },
    });
  }

  /**
   * Issues currently in the team's triage queue. Excludes snoozed-and-future
   * issues and any already-triaged issues. Ordered by createdAt ASC so the
   * oldest inbound work surfaces first.
   */
  async getQueue(teamId: string): Promise<Issue[]> {
    const triageState = await this.findTriageState(teamId);
    if (!triageState) {
      return [];
    }

    const now = new Date();
    return this.prisma.issue.findMany({
      include: { labelAssignments: { include: { label: true } } },
      orderBy: { createdAt: 'asc' },
      where: {
        archivedAt: null,
        OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: now } }],
        stateId: triageState.id,
        teamId,
        trashed: false,
      },
    });
  }

  /** Number of issues currently visible in a team's triage queue. */
  async getQueueCount(teamId: string): Promise<number> {
    const triageState = await this.findTriageState(teamId);
    if (!triageState) {
      return 0;
    }
    const now = new Date();
    return this.prisma.issue.count({
      where: {
        archivedAt: null,
        OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: now } }],
        stateId: triageState.id,
        teamId,
        trashed: false,
      },
    });
  }

  /**
   * Accept an issue out of triage by transitioning to a target state and
   * optionally setting assignee/priority/cycle. The target state is required
   * — typically the team's backlog or default state. Sets `triagedAt`.
   */
  async accept(
    deps: TriageWriteDeps,
    issueId: string,
    input: {
      assigneeId?: string | null;
      cycleId?: string | null;
      priority?: number;
      stateId: string;
    },
  ): Promise<TriageDecision> {
    const { issue, triageStateId } = await this.findQueued(issueId);

    // Target state must belong to the same team. Without this check a caller
    // could cross-team an issue by passing a stateId from another team/org.
    const targetState = await this.prisma.workflowState.findFirst({
      select: { id: true, teamId: true, type: true },
      where: { archivedAt: null, id: input.stateId },
    });
    if (!targetState || targetState.teamId !== issue.teamId) {
      throw new TriageInvalidTargetStateError();
    }
    // Accepting into triage would stamp `triagedAt` on an issue still queued.
    if (targetState.type === 'triage') {
      throw new TriageInvalidTargetStateError('An issue cannot be accepted into a triage state');
    }

    const update: IssueUpdateInput = { stateId: input.stateId };
    if ('assigneeId' in input) {
      if (
        input.assigneeId &&
        !(await isAssignableUser(this.prisma, issue.organizationId, input.assigneeId))
      ) {
        throw new TriageInvalidAssigneeError();
      }
      update.assigneeId = input.assigneeId;
    }
    if (input.priority !== undefined) {
      update.priority = input.priority;
    }
    if ('cycleId' in input) {
      // Validate the cycle belongs to the same team. Mirrors the stateId
      // check above — caller-supplied references must respect team scope.
      if (input.cycleId) {
        const cycle = await this.prisma.cycle.findFirst({
          select: { id: true },
          where: { archivedAt: null, id: input.cycleId, teamId: issue.teamId },
        });
        if (!cycle) {
          throw new TriageInvalidCycleError();
        }
      }
      update.cycleId = input.cycleId;
    }

    return this.decide(deps, { issue, stateType: targetState.type, triageStateId, update });
  }

  /**
   * Decline an issue from triage by canceling it. Moves to the team's
   * `canceled` workflow state and sets `canceledAt` and `triagedAt`.
   */
  async decline(deps: TriageWriteDeps, issueId: string): Promise<TriageDecision> {
    const { issue, triageStateId } = await this.findQueued(issueId);
    const stateId = await this.findCanceledStateId(issue.teamId);
    return this.decide(deps, {
      issue,
      stateType: 'canceled',
      triageStateId,
      update: { stateId },
    });
  }

  /**
   * Mark an issue as a duplicate of another. Creates a `duplicate` IssueRelation
   * and cancels the duplicate (same flow as decline). Both issues must belong
   * to the same organization. Self-references are rejected.
   *
   * A new relation row gets its own `'I' IssueRelation` SyncAction, recorded in
   * the same transaction — without that, other clients won't see the relation
   * until a full bootstrap. An existing link is left alone (idempotent re-call).
   */
  async markDuplicate(
    deps: TriageWriteDeps,
    issueId: string,
    canonicalIssueId: string,
  ): Promise<TriageDecision> {
    if (issueId === canonicalIssueId) {
      throw new TriageDuplicateSelfError();
    }
    const [issue, canonical] = await Promise.all([
      this.prisma.issue.findUnique({ where: { id: issueId } }),
      this.prisma.issue.findUnique({ where: { id: canonicalIssueId } }),
    ]);
    if (!issue || !canonical) {
      throw new TriageIssueNotFoundError();
    }
    if (issue.organizationId !== canonical.organizationId) {
      throw new TriageCrossOrgError();
    }
    const triageStateId = await this.requireQueued(issue);
    const stateId = await this.findCanceledStateId(issue.teamId);
    return this.decide(deps, {
      duplicateOf: canonicalIssueId,
      issue,
      stateType: 'canceled',
      triageStateId,
      update: { stateId },
    });
  }

  private async findQueued(issueId: string): Promise<{ issue: Issue; triageStateId: string }> {
    const issue = await this.prisma.issue.findUnique({ where: { id: issueId } });
    if (!issue) {
      throw new TriageIssueNotFoundError();
    }
    return { issue, triageStateId: await this.requireQueued(issue) };
  }

  private async requireQueued(issue: Issue): Promise<string> {
    const triageState = await this.findTriageState(issue.teamId);
    if (!triageState) {
      throw new TriageNotEnabledError();
    }
    if (triageState.id !== issue.stateId) {
      throw new TriageNotInQueueError();
    }
    return triageState.id;
  }

  private async findCanceledStateId(teamId: string): Promise<string> {
    const canceledState = await this.prisma.workflowState.findFirst({
      orderBy: { position: 'asc' },
      select: { id: true },
      where: { archivedAt: null, teamId, type: 'canceled' },
    });
    if (!canceledState) {
      throw new TriageMissingTargetStateError('canceled');
    }
    return canceledState.id;
  }

  private async decide(
    deps: TriageWriteDeps,
    params: {
      duplicateOf?: string;
      issue: Issue;
      stateType: string;
      triageStateId: string;
      update: IssueUpdateInput;
    },
  ): Promise<TriageDecision> {
    const { duplicateOf, issue, stateType, triageStateId, update } = params;
    const orgId = issue.organizationId;
    const decidedAt = new Date();
    const syncActions: SyncActionRow[] = [];

    const { changes, issue: updated } = await deps.issue.update(
      issue.id,
      update,
      async (client, written) => {
        // `SyncWriteClient` names only what recording a SyncAction needs; what
        // arrives here is the whole transaction client.
        const tx = client as unknown as Pick<PrismaClient, '$queryRaw' | 'issue' | 'issueRelation'>;

        // Every decision pins updatedAt === triagedAt (and the stamps it sets)
        // so `revert` can tell "untouched since the decision" from "edited
        // since" without a table of its own.
        const pinned = await tx.issue.update({
          data: {
            canceledAt: stateType === 'canceled' ? decidedAt : null,
            completedAt: stateType === 'completed' ? decidedAt : null,
            startedAt:
              stateType === 'started' && !issue.startedAt ? decidedAt : written.issue.startedAt,
            triagedAt: decidedAt,
            updatedAt: decidedAt,
          },
          omit: { descriptionState: true },
          where: { id: issue.id },
        });
        // Onto the same object, so the returned issue and `changes` carry it.
        Object.assign(written.issue, pinned);

        if (duplicateOf) {
          const existing = await tx.issueRelation.findFirst({
            where: { issueId: issue.id, relatedIssueId: duplicateOf, type: 'duplicate' },
          });
          if (!existing) {
            // Stamped with the decision's own timestamp: revert removes exactly
            // the relations created at `triagedAt`, never an older/newer one.
            const relation: IssueRelation = await tx.issueRelation.create({
              data: {
                createdAt: decidedAt,
                issueId: issue.id,
                relatedIssueId: duplicateOf,
                type: 'duplicate',
              },
            });
            syncActions.push(
              await deps.sync.recordSyncAction(
                tx,
                orgId,
                'I',
                'IssueRelation',
                relation.id,
                relation,
              ),
            );
          }
        }

        syncActions.push(
          await deps.sync.recordSyncAction(tx, orgId, 'U', 'Issue', issue.id, written.issue),
        );
      },
      {
        // Compare-and-swap under the row lock: of two concurrent decisions only
        // the first finds the issue still queued.
        authorize: async current => {
          if (current.stateId !== triageStateId) {
            throw new TriageNotInQueueError();
          }
        },
        // `revert` restores this one issue, so a decision may change no other.
        cascade: false,
      },
    );
    for (const action of syncActions) {
      deps.sync.publish(action);
    }
    return { changes, issue: updated, syncActions };
  }

  /**
   * Undo an accept / decline / mark-duplicate: put the issue back in the
   * triage state and clear `triagedAt` and the lifecycle stamps the decision
   * set. Only valid for
   * TRIAGE_REVERT_WINDOW_MS after the decision, so it cannot be used to
   * rewrite old history. A `duplicate` relation created by the same decision
   * is removed (ids returned so the resolver can emit `D` SyncActions).
   * The CAS is on (stateId, triagedAt, updatedAt): every decision stamps
   * `updatedAt === triagedAt`, so any later edit (moved to In Progress,
   * retitled, reassigned...) bumps `updatedAt` and the revert is refused
   * rather than clobbering that later work. Edits by the rules the decision
   * triggered do not count (see `triageDecisionAutomation`); what they set besides
   * the state and its stamps stays. Only relations created AT the
   * decision's timestamp are removed.
   */
  async revert(issueId: string): Promise<{ issue: Issue; removedRelationIds: string[] }> {
    const issue = await this.prisma.issue.findUnique({ where: { id: issueId } });
    if (!issue) {
      throw new TriageIssueNotFoundError();
    }
    const triageState = await this.findTriageState(issue.teamId);
    if (!triageState) {
      throw new TriageNotEnabledError();
    }
    const decidedAt = issue.triagedAt;
    if (
      issue.stateId === triageState.id ||
      !decidedAt ||
      Date.now() - decidedAt.getTime() > TRIAGE_REVERT_WINDOW_MS ||
      // Every decision pins updatedAt === triagedAt; anything else means the
      // issue was edited (or moved on) after the decision, and undoing it
      // would clobber that later work.
      issue.updatedAt.getTime() !== decidedAt.getTime()
    ) {
      throw new TriageNotRevertableError();
    }
    return this.prisma.$transaction(async tx => {
      const result = await tx.issue.updateMany({
        data: {
          canceledAt: null,
          completedAt: null,
          // Older than the decision means it predates triage: keep it. Later
          // means a rule the decision triggered started the issue.
          startedAt: issue.startedAt && issue.startedAt < decidedAt ? issue.startedAt : null,
          stateId: triageState.id,
          triagedAt: null,
        },
        where: {
          id: issueId,
          stateId: issue.stateId,
          triagedAt: decidedAt,
          updatedAt: decidedAt,
        },
      });
      if (result.count === 0) {
        throw new TriageNotRevertableError();
      }
      const relations = await tx.issueRelation.findMany({
        select: { id: true },
        where: {
          createdAt: decidedAt,
          issueId,
          type: 'duplicate',
        },
      });
      if (relations.length > 0) {
        await tx.issueRelation.deleteMany({ where: { id: { in: relations.map(r => r.id) } } });
      }
      const updated = await tx.issue.findUnique({ where: { id: issueId } });
      if (!updated) {
        throw new TriageIssueNotFoundError();
      }
      return { issue: updated, removedRelationIds: relations.map(r => r.id) };
    });
  }

  /**
   * Snooze an issue, hiding it from the triage queue until `until`. The issue
   * stays in the triage state — `triagedAt` is NOT set, since it hasn't been
   * resolved. `until` must be in the future.
   */
  async snooze(issueId: string, until: Date, snoozedById: string): Promise<Issue> {
    if (until <= new Date()) {
      throw new TriageSnoozeInvalidDateError();
    }
    const issue = await this.prisma.issue.findUnique({ where: { id: issueId } });
    if (!issue) {
      throw new TriageIssueNotFoundError();
    }
    const triageState = await this.findTriageState(issue.teamId);
    if (!triageState) {
      throw new TriageNotEnabledError();
    }
    if (triageState.id !== issue.stateId) {
      throw new TriageNotInQueueError();
    }

    // Atomic CAS — see accept() for rationale. A concurrent accept/decline
    // could otherwise leave the just-resolved issue with a stale snooze.
    const result = await this.prisma.issue.updateMany({
      data: { snoozedById, snoozedUntilAt: until },
      where: { id: issueId, stateId: triageState.id },
    });
    if (result.count === 0) {
      throw new TriageNotInQueueError();
    }
    const updated = await this.prisma.issue.findUnique({ where: { id: issueId } });
    if (!updated) {
      throw new TriageIssueNotFoundError();
    }
    return updated;
  }
}

export class TriageNotEnabledError extends Error {
  constructor() {
    super('Triage is not enabled for this team');
    this.name = 'TriageNotEnabledError';
  }
}

export class TriageInvalidTargetStateError extends Error {
  constructor(message = 'Target workflow state must belong to the same team') {
    super(message);
    this.name = 'TriageInvalidTargetStateError';
  }
}

export class TriageNotInQueueError extends Error {
  constructor() {
    super('Issue is not in the triage queue');
    this.name = 'TriageNotInQueueError';
  }
}

export class TriageIssueNotFoundError extends Error {
  constructor() {
    super('Issue not found');
    this.name = 'TriageIssueNotFoundError';
  }
}

export class TriageMissingTargetStateError extends Error {
  constructor(stateType: string) {
    super(`Team has no ${stateType} workflow state`);
    this.name = 'TriageMissingTargetStateError';
  }
}

export class TriageDuplicateSelfError extends Error {
  constructor() {
    super('Cannot mark an issue as a duplicate of itself');
    this.name = 'TriageDuplicateSelfError';
  }
}

export class TriageCrossOrgError extends Error {
  constructor() {
    super('Both issues must belong to the same organization');
    this.name = 'TriageCrossOrgError';
  }
}

export class TriageSnoozeInvalidDateError extends Error {
  constructor() {
    super('Snooze date must be in the future');
    this.name = 'TriageSnoozeInvalidDateError';
  }
}

export class TriageInvalidAssigneeError extends Error {
  constructor() {
    super('Assignee must be a member of the workspace');
    this.name = 'TriageInvalidAssigneeError';
  }
}

export class TriageInvalidCycleError extends Error {
  constructor() {
    super('Cycle must belong to the same team as the issue');
    this.name = 'TriageInvalidCycleError';
  }
}

export class TriageNotRevertableError extends Error {
  constructor() {
    super('This triage decision can no longer be undone');
    this.name = 'TriageNotRevertableError';
  }
}
