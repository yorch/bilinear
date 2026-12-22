import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBCycle } from '@/lib/db';
import { cyclesForPicker, formatCycleRange } from './cycle-utils';

const cycle = (id: string, startsAt: string, endsAt: string, completedAt?: string) =>
  ({ completedAt, endsAt, id, startsAt }) as DBCycle;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-06-10T12:00:00Z');
});
afterEach(() => {
  vi.useRealTimers();
});

describe('cyclesForPicker', () => {
  it('puts the active cycle first, then upcoming nearest first, then past latest first', () => {
    const order = cyclesForPicker([
      cycle('oldest', '2026-04-01', '2026-04-15', '2026-04-15'),
      cycle('later', '2026-07-01', '2026-07-15'),
      cycle('past', '2026-05-15', '2026-06-01', '2026-06-01'),
      cycle('next', '2026-06-15', '2026-07-01'),
      cycle('active', '2026-06-01', '2026-06-15'),
    ]).map(c => c.id);
    expect(order).toEqual(['active', 'next', 'later', 'past', 'oldest']);
  });
});

describe('formatCycleRange', () => {
  const format = (value: string | Date, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(new Date(value));

  it('ends on the last day of the cycle, not the midnight after it', () => {
    const c = cycle('c', '2026-06-01T00:00:00Z', '2026-06-15T00:00:00Z');
    expect(formatCycleRange(c, format)).toBe('Jun 1 – Jun 14');
  });

  it('adds the year outside the current one', () => {
    const c = cycle('c', '2025-06-01T00:00:00Z', '2025-06-15T00:00:00Z');
    expect(formatCycleRange(c, format)).toBe('Jun 1, 2025 – Jun 14, 2025');
  });
});
