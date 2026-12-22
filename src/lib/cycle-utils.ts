import type { DBCycle } from '@/lib/db';

export function isActiveCycle(cycle: DBCycle): boolean {
  const now = Date.now();
  const startsAtMs = new Date(cycle.startsAt).getTime();
  const endsAtMs = new Date(cycle.endsAt).getTime();
  return !cycle.completedAt && startsAtMs <= now && endsAtMs > now;
}

/**
 * The last day of a cycle. `endsAt` is exclusive: a generated cycle ends at the
 * midnight the next one starts, which is not one of its own days.
 */
export function lastCycleDay(endsAt: string): Date {
  return new Date(new Date(endsAt).getTime() - 1);
}

/** The first of `cycles` that shares any time with the range (ends exclusive). */
export function findOverlappingCycle<T extends Pick<DBCycle, 'endsAt' | 'startsAt'>>(
  cycles: readonly T[],
  start: Date,
  end: Date,
): T | undefined {
  return cycles.find(c => new Date(c.startsAt) < end && new Date(c.endsAt) > start);
}

/** A cycle's name, or the localized "Cycle 3" when it has none. */
export function getCycleDisplayName(
  cycle: Pick<DBCycle, 'name' | 'number'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return cycle.name || t('cycles.defaultName', { number: cycle.number });
}

/**
 * Cycles in the order someone assigning work reaches for them: the active one,
 * then what comes next, nearest first, then past ones, latest first.
 */
export function cyclesForPicker<T extends DBCycle>(cycles: readonly T[]): T[] {
  const now = Date.now();
  const rank = (c: T) =>
    isActiveCycle(c) ? 0 : !c.completedAt && new Date(c.startsAt).getTime() > now ? 1 : 2;
  return [...cycles].sort((a, b) => {
    const byStart = new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime();
    return rank(a) - rank(b) || (rank(a) === 2 ? -byStart : byStart);
  });
}

/**
 * "Jan 5 – Jan 18". The year appears only when it disambiguates: a range crossing
 * New Year, or one outside the current year ("Dec 21 – Jan 4" reads as the wrong Jan).
 */
export function formatCycleRange(
  cycle: Pick<DBCycle, 'endsAt' | 'startsAt'>,
  formatDate: (value: string | Date, options: Intl.DateTimeFormatOptions) => string,
): string {
  const start = new Date(cycle.startsAt);
  const end = lastCycleDay(cycle.endsAt);
  const withYear =
    start.getFullYear() !== end.getFullYear() || end.getFullYear() !== new Date().getFullYear();
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    ...(withYear && { year: 'numeric' }),
  };
  return `${formatDate(start, options)} – ${formatDate(end, options)}`;
}
