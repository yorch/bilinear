import { act, renderHook } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRecentIssues } from '@/lib/recent-issues';
import { RootStore } from '@/stores/root-store';

const { holder } = vi.hoisted(() => ({ holder: {} as { store: RootStore } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));

import { useRecentItems } from './use-recent-items';

const issue = (id: string) => ({
  id,
  identifier: `ENG-${id}`,
  teamKey: 'ENG',
  title: `Issue ${id}`,
});
const ids = (items: { id: string }[]) => items.map(i => i.id);
const signInAs = (userId: string | null) =>
  runInAction(() => {
    holder.store.userStore.currentUserId = userId;
  });

function open(workspace: string, ...opened: string[]) {
  const { result } = renderHook(() => useRecentItems(workspace));
  for (const id of opened) {
    act(() => result.current.addRecent(issue(id)));
  }
  return result;
}

describe('useRecentItems', () => {
  beforeEach(() => {
    localStorage.clear();
    holder.store = new RootStore();
    signInAs('ana');
  });

  it('starts empty when nothing is in storage', () => {
    expect(open('acme').current.items).toEqual([]);
  });

  it('stores ids and times, and no text of the issue', () => {
    open('acme', '1');
    const stored = JSON.parse(localStorage.getItem('bilinear:acme:ana:recent-issues') ?? '');
    expect(stored).toEqual([{ id: '1', visitedAt: expect.any(Number) }]);
  });

  it('lists the most recent first, each once, at most five', () => {
    expect(ids(open('acme', '1', '2', '3', '1').current.items)).toEqual(['1', '3', '2']);
    expect(ids(open('acme', '4', '5', '6').current.items)).toEqual(['6', '5', '4', '1', '3']);
  });

  it('shows what was opened from another component, and after a reload', () => {
    const palette = open('acme');
    open('acme', '1');
    expect(ids(palette.current.items)).toEqual(['1']);
    expect(ids(open('acme').current.items)).toEqual(['1']);
  });

  it('keeps workspaces apart, also when switching between them', () => {
    open('beta', 'b');
    const { rerender, result } = renderHook(({ workspace }) => useRecentItems(workspace), {
      initialProps: { workspace: 'acme' },
    });
    act(() => result.current.addRecent(issue('a')));
    expect(ids(result.current.items)).toEqual(['a']);
    rerender({ workspace: 'beta' });
    expect(ids(result.current.items)).toEqual(['b']);
    rerender({ workspace: 'acme' });
    expect(ids(result.current.items)).toEqual(['a']);
  });

  it('keeps users apart, and has no list before the user is known', () => {
    open('acme', '1');
    signInAs('bob');
    expect(open('acme').current.items).toEqual([]);
    signInAs(null);
    expect(open('acme', '2').current.items).toEqual([]);
    signInAs('ana');
    expect(ids(open('acme').current.items)).toEqual(['1']);
  });

  it('empties when the lists are cleared', () => {
    const result = open('acme', '1');
    act(() => clearRecentIssues());
    expect(result.current.items).toEqual([]);
    expect(localStorage).toHaveLength(0);
  });

  it('drops the lists of older versions, which held titles', () => {
    localStorage.setItem('bilinear:acme:recent-issues', '[{"title":"classified"}]');
    localStorage.setItem('bilinear:recent-issues', '[]');
    localStorage.setItem('bilinear:acme:bob:recent-issues', '[]');
    open('acme');
    expect(Object.keys(localStorage)).toEqual(['bilinear:acme:bob:recent-issues']);
  });

  it('survives a value it cannot read', () => {
    localStorage.setItem('bilinear:acme:ana:recent-issues', '{nope');
    expect(open('acme').current.items).toEqual([]);
  });
});
