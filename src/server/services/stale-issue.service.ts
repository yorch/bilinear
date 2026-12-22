import type { Prisma, PrismaClient, Team } from '../../generated/prisma';
import { childLogger } from '../lib/logger';
import type { IssueChange } from './issue.service';
import { type IssueUpdateDeps, runIssueUpdateEffects, writeIssueUpdate } from './issue-update';
import type { SyncActionRow } from './sync.service';

const log = childLogger({ module: 'stale-issue-service' });

/**
 * Most issues handled per team per tick. A backlog that built up before a
 * period was configured drains over several ticks instead of flooding clients
 * and inboxes at once; closing notifies subscribers, so its cap is lower.
 */
const CLOSE_BATCH = 50;
const ARCHIVE_BATCH = 200;

type SweptTeam = Pick<Team, 'autoArchivePeriod' | 'autoClosePeriod' | 'id' | 'organizationId'>;

/** `date` minus `months`, clamped to the month's last day (31 March - 1 = 28/29 February). */
export function monthsBefore(date: Date, months: number): Date {
  const out = new Date(date);
  const day = out.getUTCDate();
  out.setUTCDate(1);
  out.setUTCMonth(out.getUTCMonth() - months);
  const lastDay = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, lastDay));
  return out;
}

/** An open sub-issue keeps its parent out of both sweeps. */
const NO_OPEN_CHILDREN = {
  none: {
    archivedAt: null,
    state: { type: { notIn: ['completed', 'canceled'] } },
    trashed: false,
  },
} satisfies Prisma.IssueListRelationFilter;

/**
 * Idle means nothing happened to the issue since `cutoff`, and nothing was
 * planned for it after `cutoff` either: closing real work is worse than leaving
 * a dead issue open, so any sign of life keeps it. Most of what hangs off an
 * issue does not touch the issue row's `updatedAt`, so each is asked separately.
 */
function closableWhere(team: SweptTeam, cutoff: Date): Prisma.IssueWhereInput {
  return {
    // A date in the future, or one that passed within the period, is a plan:
    // the clock starts when it arrives, not when it was set.
    AND: [
      { OR: [{ cycleId: null }, { cycle: { endsAt: { lte: cutoff } } }] },
      { OR: [{ dueDate: null }, { dueDate: { lt: cutoff } }] },
      { OR: [{ snoozedUntilAt: null }, { snoozedUntilAt: { lte: cutoff } }] },
      { OR: [{ startDate: null }, { startDate: { lt: cutoff } }] },
      // Finishing a sub-issue is progress on the parent.
      { children: { none: { archivedAt: null, trashed: false, updatedAt: { gt: cutoff } } } },
    ],
    activities: { none: { createdAt: { gt: cutoff } } },
    archivedAt: null,
    children: NO_OPEN_CHILDREN,
    comments: { none: { updatedAt: { gt: cutoff } } },
    customFieldValues: { none: { updatedAt: { gt: cutoff } } },
    files: { none: { createdAt: { gt: cutoff } } },
    issueRelations: { none: { createdAt: { gt: cutoff } } },
    pullRequests: { none: { OR: [{ state: 'open' }, { updatedAt: { gt: cutoff } }] } },
    reactions: { none: { createdAt: { gt: cutoff } } },
    relatedToIssues: { none: { createdAt: { gt: cutoff } } },
    // Rows are deleted when they fire, so any row is still pending.
    reminders: { none: {} },
    state: { type: { in: ['backlog', 'unstarted'] } },
    teamId: team.id,
    trashed: false,
    updatedAt: { lte: cutoff },
  };
}

function archivableWhere(team: SweptTeam, now: Date, cutoff: Date): Prisma.IssueWhereInput {
  return {
    AND: [
      { OR: [{ completedAt: null }, { completedAt: { lte: cutoff } }] },
      { OR: [{ canceledAt: null }, { canceledAt: { lte: cutoff } }] },
      // Archived issues do not count towards progress, so work still being
      // tracked by a cycle or a project stays until that is over.
      { OR: [{ cycleId: null }, { cycle: { endsAt: { lte: now } } }] },
      { OR: [{ projectId: null }, { project: { archivedAt: { not: null } } }] },
    ],
    archivedAt: null,
    children: NO_OPEN_CHILDREN,
    state: { type: { in: ['completed', 'canceled'] } },
    teamId: team.id,
    trashed: false,
    // Also what keeps a restored issue from being archived again right away.
    updatedAt: { lte: cutoff },
  };
}

/**
 * Applies each team's auto-close and auto-archive periods. Every ws-server
 * instance runs it: each issue is re-checked under its row lock, so an issue is
 * closed or archived once however many instances sweep at the same time.
 */
export class StaleIssueService {
  private sweeping = false;

  constructor(
    private prisma: PrismaClient,
    private deps: IssueUpdateDeps,
  ) {}

  async sweep(now: Date = new Date()): Promise<{ archived: number; closed: number }> {
    const total = { archived: 0, closed: 0 };
    if (this.sweeping) {
      return total;
    }
    this.sweeping = true;
    try {
      const teams = await this.prisma.team.findMany({
        select: { autoArchivePeriod: true, autoClosePeriod: true, id: true, organizationId: true },
        where: {
          archivedAt: null,
          OR: [{ autoArchivePeriod: { gt: 0 } }, { autoClosePeriod: { gt: 0 } }],
          organization: { archivedAt: null, suspendedAt: null },
        },
      });
      for (const team of teams) {
        try {
          total.closed += await this.closeStale(team, now);
          total.archived += await this.archiveClosed(team, now);
        } catch (err) {
          log.error({ err, teamId: team.id }, 'Stale issue sweep failed for team');
        }
      }
    } finally {
      this.sweeping = false;
    }
    if (total.archived > 0 || total.closed > 0) {
      log.info(total, 'Swept stale issues');
    }
    return total;
  }

  private async closeStale(team: SweptTeam, now: Date): Promise<number> {
    if (!team.autoClosePeriod) {
      return 0;
    }
    const canceled = await this.prisma.workflowState.findFirst({
      orderBy: { position: 'asc' },
      select: { id: true },
      where: { archivedAt: null, teamId: team.id, type: 'canceled' },
    });
    if (!canceled) {
      return 0;
    }
    const where = closableWhere(team, monthsBefore(now, team.autoClosePeriod));
    const candidates = await this.prisma.issue.findMany({
      orderBy: { updatedAt: 'asc' },
      select: { id: true },
      take: CLOSE_BATCH,
      where,
    });

    const changes: IssueChange[] = [];
    for (const { id } of candidates) {
      let stillStale = true;
      try {
        const written = await writeIssueUpdate(this.deps, {
          authorize: async () => {
            // Runs while the row is locked, so this sees whatever another
            // instance or a person committed since the batch was read.
            stillStale = (await this.prisma.issue.count({ where: { ...where, id } })) > 0;
            if (!stillStale) {
              throw new Error('Issue is no longer stale');
            }
          },
          // Giving up on an idle sub-issue does not make its parent, which
          // someone may be working on, completed.
          cascade: false,
          input: { stateId: canceled.id },
          issueId: id,
          orgId: team.organizationId,
        });
        changes.push(...written.changes);
      } catch (err) {
        if (stillStale) {
          log.error({ err, issueId: id }, 'Auto-close failed for issue');
        }
      }
    }
    // One call for the batch: that is what caps the emails one person gets.
    await runIssueUpdateEffects(this.deps, {
      actorId: null,
      changes,
      orgId: team.organizationId,
    });
    return changes.length;
  }

  private async archiveClosed(team: SweptTeam, now: Date): Promise<number> {
    if (!team.autoArchivePeriod) {
      return 0;
    }
    const where = archivableWhere(team, now, monthsBefore(now, team.autoArchivePeriod));
    const candidates = await this.prisma.issue.findMany({
      orderBy: { updatedAt: 'asc' },
      select: { id: true },
      take: ARCHIVE_BATCH,
      where,
    });
    if (candidates.length === 0) {
      return 0;
    }

    const syncActions: SyncActionRow[] = [];
    const archived = await this.prisma.$transaction(
      async tx => {
        // SKIP LOCKED: a row another instance or an edit holds waits for the
        // next tick. The re-read below drops rows that changed before the lock.
        const locked = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "issues"
          WHERE "id" = ANY(${candidates.map(c => c.id)}::uuid[])
          ORDER BY "id"
          FOR UPDATE SKIP LOCKED`;
        const due = await tx.issue.findMany({
          select: { id: true },
          where: { ...where, id: { in: locked.map(r => r.id) } },
        });
        if (due.length === 0) {
          return [];
        }
        const issues = await tx.issue.updateManyAndReturn({
          data: { archivedAt: now, autoArchivedAt: now },
          where: { id: { in: due.map(d => d.id) } },
        });
        for (const issue of issues) {
          syncActions.push(
            await this.deps.sync.recordSyncAction(
              tx,
              team.organizationId,
              'A',
              'Issue',
              issue.id,
              issue,
            ),
          );
        }
        return issues;
      },
      { timeout: 30_000 },
    );
    if (archived.length === 0) {
      return 0;
    }

    for (const action of syncActions) {
      this.deps.sync.publish(action);
    }
    // The rows are archived either way; a failed extra must not stop the sweep.
    const extras = await Promise.allSettled([
      this.deps.issueActivity.createMany(
        archived.map(issue => ({ field: 'archived', issueId: issue.id, newValue: 'true' })),
      ),
      this.deps.webhook.dispatchEvents(
        team.organizationId,
        'issue.archived',
        archived.map(issue => ({ data: issue, teamId: issue.teamId })),
      ),
    ]);
    for (const extra of extras) {
      if (extra.status === 'rejected') {
        log.error({ err: extra.reason, teamId: team.id }, 'Auto-archive side effect failed');
      }
    }
    return archived.length;
  }
}
