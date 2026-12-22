import type { DBCycle } from '@/lib/db';

export function isActiveCycle(cycle: DBCycle): boolean {
  const now = Date.now();
  const startsAtMs = new Date(cycle.startsAt).getTime();
  const endsAtMs = new Date(cycle.endsAt).getTime();
  return !cycle.completedAt && startsAtMs <= now && endsAtMs > now;
}

/** A cycle's name, or the localized "Cycle 3" when it has none. */
export function getCycleDisplayName(
  cycle: Pick<DBCycle, 'name' | 'number'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  return cycle.name || t('cycles.defaultName', { number: cycle.number });
}
