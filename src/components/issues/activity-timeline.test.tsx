import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { translate } from '@/lib/i18n';
import { ActivityTimeline } from './activity-timeline';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string, params?: Record<string, string>) => translate('en', key, params);
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({
    formatDate: (d: Date) => `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`,
    formatRelativeTime: () => 'now',
  }),
}));

const byId = (rows: Record<string, object>) => ({ findById: (id: string) => rows[id] ?? null });
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    cycleStore: byId({ c1: { name: 'Sprint 7', number: 7 } }),
    issueStore: byId({ i9: { identifier: 'ENG-9' } }),
    labelStore: byId({ l1: { name: 'bug' } }),
    projectStore: byId({ p1: { name: 'Apollo' } }),
    userStore: byId({ u1: { displayName: 'Bob' } }),
    workflowStateStore: byId({ s1: { name: 'Todo' }, s2: { name: 'Done' } }),
  }),
}));

const gqlQuery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlQuery }));

const entry = (field: string, oldValue: string | null, newValue: string | null) => ({
  actor: { avatarBgColor: 'c', displayName: 'Ann', id: 'a', initials: 'A' },
  createdAt: '2026-01-01T00:00:00Z',
  field,
  id: `${field}-${oldValue}-${newValue}`,
  newValue,
  oldValue,
});

afterEach(() => vi.useRealTimers());

describe('ActivityTimeline', () => {
  it.each([
    [entry('stateId', 's1', 's2'), 'Ann changed status from Todo to Done'],
    [entry('stateId', 'gone', 's2'), 'Ann changed status from (unavailable) to Done'],
    [
      { ...entry('stateId', 'archived', 's2'), oldStateName: 'In Review' },
      'Ann changed status from In Review to Done',
    ],
    [entry('assigneeId', null, 'u1'), 'Ann set assignee to Bob'],
    [entry('projectId', null, 'p1'), 'Ann set project to Apollo'],
    [entry('cycleId', null, 'c1'), 'Ann set cycle to Sprint 7'],
    [entry('parentId', null, 'i9'), 'Ann set parent issue to ENG-9'],
    [entry('priority', '0', '1'), 'Ann changed priority from No priority to Urgent'],
    [entry('dueDate', null, '2026-12-22'), 'Ann set due date to 2026/12/22'],
    [entry('labelAdded', null, 'l1'), 'Ann added the label bug'],
    [entry('labelRemoved', 'l1', null), 'Ann removed the label bug'],
    [entry('commentResolved', null, 'cm1'), 'Ann resolved a comment'],
    [entry('commentUnresolved', 'cm1', null), 'Ann reopened a comment'],
    [entry('trashed', 'false', 'true'), 'Ann moved this issue to the trash'],
    [entry('title', 'A', 'B'), 'Ann changed title from A to B'],
  ])('describes $field in names, not ids', async (row, text) => {
    gqlQuery.mockResolvedValue([row]);
    render(<ActivityTimeline issueId="i1" />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('refetches quietly, after a delay, when the server-side row changes', async () => {
    vi.useFakeTimers();
    gqlQuery.mockReset().mockResolvedValue([entry('title', 'A', 'B')]);
    const { rerender } = render(<ActivityTimeline issueId="i1" refetchKey="1" />);
    await act(async () => vi.runAllTimersAsync());
    expect(gqlQuery).toHaveBeenCalledTimes(1);
    rerender(<ActivityTimeline issueId="i1" refetchKey="2" />);
    // Not immediately: the activity row is written just after the announcement.
    expect(gqlQuery).toHaveBeenCalledTimes(1);
    await act(async () => vi.runAllTimersAsync());
    expect(gqlQuery).toHaveBeenCalledTimes(2);
  });
});
