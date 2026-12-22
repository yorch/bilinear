import type { Prisma, PrismaClient } from '../../generated/prisma';
import { COUNTED_IN_HISTORY } from './issue-history';

const DAY_MS = 86_400_000;

export interface BurndownPoint {
  completed: number;
  /** YYYY-MM-DD */
  date: string;
  remaining: number;
  scope: number;
}

/**
 * What a cycle's issues amount to. `planned + scopeCreep + carriedOver = scope`:
 * every issue is in exactly one of the three.
 */
export interface CycleStats {
  burndown: BurndownPoint[];
  carriedOver: number;
  completed: number;
  completedPoints: number;
  planned: number;
  /** Completed or canceled: no longer work to do. */
  resolved: number;
  scope: number;
  scopeCreep: number;
}

export interface CycleForStats {
  carriedIssueIds: string[];
  carryoverCount: number;
  completionSnapshot: unknown;
  endsAt: Date;
  id: string;
  startsAt: Date;
}

/** Drop into a `select` to read what {@link readCycleStats} needs. */
export const CYCLE_STATS_SELECT = {
  carriedIssueIds: true,
  carryoverCount: true,
  completionSnapshot: true,
  endsAt: true,
  id: true,
  startsAt: true,
} satisfies Prisma.CycleSelect;

/**
 * The record of a completed cycle, or null when it has none: the cycle is still
 * open, or it was completed before the record was kept.
 */
export function completionSnapshot(cycle: { completionSnapshot?: unknown }): CycleStats | null {
  const stored = cycle.completionSnapshot as Partial<CycleStats> | null | undefined;
  return typeof stored?.scope === 'number' ? (stored as CycleStats) : null;
}

/** A completed cycle's record, or the live numbers of one that has none. */
export async function readCycleStats(
  prisma: Pick<PrismaClient, 'issue'>,
  cycle: CycleForStats,
  now: Date = new Date(),
): Promise<CycleStats> {
  return completionSnapshot(cycle) ?? (await liveCycleStats(prisma, cycle, now));
}

/** The numbers as the cycle's issues stand right now. */
export async function liveCycleStats(
  prisma: Pick<PrismaClient, 'issue'>,
  cycle: Omit<CycleForStats, 'completionSnapshot'>,
  now: Date,
): Promise<CycleStats> {
  const issues = await prisma.issue.findMany({
    select: {
      addedToCycleAt: true,
      canceledAt: true,
      completedAt: true,
      estimate: true,
      id: true,
      state: { select: { type: true } },
    },
    where: { ...COUNTED_IN_HISTORY, cycleId: cycle.id },
  });
  const completed = issues.filter(i => i.completedAt !== null);

  // Work added during the cycle's first day is still planning, as in the
  // burndown, where it is part of the scope the first day ends with.
  const firstDayEnds = cycle.startsAt.getTime() + DAY_MS;
  const carriedIds = new Set(cycle.carriedIssueIds);
  const carried = issues.filter(i => carriedIds.has(i.id)).length;
  const added = issues.flatMap(i =>
    i.addedToCycleAt && !carriedIds.has(i.id) ? [i.addedToCycleAt.getTime()] : [],
  );
  const addedLate = added.filter(at => at >= firstDayEnds).length;
  // Rollovers from before the ids were kept left only a count. Never claim more
  // than there are issues it could be about.
  const unidentified = Math.min(
    Math.max(0, cycle.carryoverCount - cycle.carriedIssueIds.length),
    added.length,
  );
  const scopeCreep = Math.max(0, addedLate - unidentified);
  const carriedOver = carried + unidentified;

  return {
    burndown: burndown(cycle, issues, now),
    carriedOver,
    completed: completed.length,
    completedPoints: completed.reduce((sum, i) => sum + (i.estimate ?? 0), 0),
    planned: issues.length - scopeCreep - carriedOver,
    resolved: issues.filter(i => i.state.type === 'completed' || i.state.type === 'canceled')
      .length,
    scope: issues.length,
    scopeCreep,
  };
}

/**
 * One point per day of the cycle up to `now`. Days run from `startsAt`, not from
 * UTC midnight: a cycle created by hand starts at its author's midnight, so UTC
 * days would cut its first day short. Each is labelled with the date at its
 * midpoint, which is the author's calendar date for nearly every time zone.
 */
function burndown(
  cycle: Pick<CycleForStats, 'endsAt' | 'startsAt'>,
  issues: ReadonlyArray<{
    addedToCycleAt: Date | null;
    canceledAt: Date | null;
    completedAt: Date | null;
  }>,
  now: Date,
): BurndownPoint[] {
  if (issues.length === 0) {
    return [];
  }
  const start = cycle.startsAt.getTime();
  const end = Math.min(cycle.endsAt.getTime(), now.getTime());
  // Rounded: a cycle that spans a clock change is an hour off a whole number of
  // days, and that hour belongs to its last one.
  const cycleDays = Math.max(1, Math.round((cycle.endsAt.getTime() - start) / DAY_MS));
  const days = Math.min(cycleDays, Math.max(0, Math.ceil((end - start) / DAY_MS)));
  const scopeDelta = new Array<number>(days).fill(0);
  const completedDelta = new Array<number>(days).fill(0);
  const canceledDelta = new Array<number>(days).fill(0);
  const count = (delta: number[], at: Date | null) => {
    if (days > 0 && (!at || at.getTime() < cycle.endsAt.getTime())) {
      const day = at ? Math.max(0, Math.floor((at.getTime() - start) / DAY_MS)) : 0;
      delta[Math.min(day, days - 1)]++;
    }
  };
  for (const issue of issues) {
    count(scopeDelta, issue.addedToCycleAt);
    if (issue.completedAt) {
      count(completedDelta, issue.completedAt);
    } else if (issue.canceledAt) {
      count(canceledDelta, issue.canceledAt);
    }
  }

  let scope = 0;
  let completed = 0;
  let canceled = 0;
  return scopeDelta.map((added, day) => {
    scope += added;
    completed += completedDelta[day];
    canceled += canceledDelta[day];
    return {
      completed,
      date: new Date(start + (day + 0.5) * DAY_MS).toISOString().slice(0, 10),
      remaining: Math.max(0, scope - completed - canceled),
      scope,
    };
  });
}
