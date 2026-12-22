/**
 * A due date is a calendar day. Checked under real timezones by switching
 * `process.env.TZ`, which Node re-reads for every subsequent `Date` operation.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { formatDueDate, getDueDateColor } from './issue-utils';

const ORIGINAL_TZ = process.env.TZ;
afterEach(() => vi.useRealTimers());
afterAll(() => {
  if (ORIGINAL_TZ === undefined) {
    delete process.env.TZ;
  } else {
    process.env.TZ = ORIGINAL_TZ;
  }
});

describe.each(['America/Los_Angeles', 'UTC', 'Pacific/Kiritimati'])('due dates in %s', zone => {
  it.each(['2026-10-23', '2026-10-23T00:00:00.000Z'])('reads %s as October 23', value => {
    process.env.TZ = zone;
    vi.useFakeTimers({ now: new Date(2026, 9, 23, 12, 0) });
    expect(formatDueDate(value)).toBe('Oct 23');
    // Due today: neither overdue nor merely "soon".
    expect(getDueDateColor(value)).toBe('text-warning-subtle-foreground');
  });
});

it('treats an unreadable date as no date', () => {
  expect(formatDueDate('nonsense')).toBe('');
  expect(getDueDateColor('nonsense')).toBe('text-muted-foreground');
});
