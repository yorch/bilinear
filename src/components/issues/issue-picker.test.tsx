import { fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBIssue } from '@/lib/db';
import { RootStore } from '@/stores/root-store';
import { IssuePicker } from './issue-picker';

const { storeHolder } = vi.hoisted(() => ({ storeHolder: {} as { current: RootStore } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));

const issue = (n: number, day: number) =>
  ({
    id: `i${n}`,
    identifier: `ENG-${n}`,
    teamId: 't',
    title: `Issue ${n}`,
    updatedAt: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`,
  }) as DBIssue;

const listed = () => screen.queryAllByText(/^ENG-\d+$/).map(el => el.textContent);

beforeEach(() => {
  storeHolder.current = new RootStore();
});

describe('IssuePicker suggestions', () => {
  it('lists the five most recently updated, minus the excluded, and follows edits', () => {
    const { issueStore } = storeHolder.current;
    issueStore.upsertMany([3, 9, 1, 7, 5, 8, 2, 6, 4].map(n => issue(n, n)));
    render(
      <IssuePicker
        excludeId="i9"
        excludeIds={new Set(['i7'])}
        onSelect={vi.fn()}
        triggerChildren="pick"
      />,
    );
    fireEvent.click(screen.getByText('pick'));
    expect(listed()).toEqual(['ENG-8', 'ENG-6', 'ENG-5', 'ENG-4', 'ENG-3']);

    act(() => issueStore.optimisticUpdate('i1', { updatedAt: '2026-01-20T00:00:00Z' }));
    expect(listed()).toEqual(['ENG-1', 'ENG-8', 'ENG-6', 'ENG-5', 'ENG-4']);
  });
});
