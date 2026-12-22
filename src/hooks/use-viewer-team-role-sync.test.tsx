import { act, render } from '@testing-library/react';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBTeam } from '@/lib/db';
import { canWriteToTeam, clearViewerTeamRoles, isViewerTeamGuest } from '@/lib/viewer-team-roles';
import { RootStore } from '@/stores/root-store';
import { useViewerTeamRoleSync } from './use-viewer-team-role-sync';

const { gqlQuery, storeHolder } = vi.hoisted(() => ({
  gqlQuery: vi.fn(),
  storeHolder: {} as { current: RootStore },
}));
vi.mock('@/lib/graphql', () => ({ gqlQuery }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));

const team = (id: string) => ({ createdAt: '1', id, key: id, name: id }) as DBTeam;

const Probe = observer(function Probe() {
  useViewerTeamRoleSync();
  return null;
});

beforeEach(() => {
  gqlQuery.mockReset();
  storeHolder.current = new RootStore();
  storeHolder.current.teamStore.upsertMany([team('a'), team('b'), team('c')]);
  storeHolder.current.userStore.setCurrentUserId('me');
});

describe('useViewerTeamRoleSync', () => {
  it('follows the memberships, re-reading them when the sync engine refills the teams', async () => {
    gqlQuery.mockResolvedValue([
      { role: 'member', teamId: 'a' },
      { role: 'guest', teamId: 'b' },
    ]);
    await act(async () => {
      render(<Probe />);
    });
    expect(['a', 'b', 'c'].map(canWriteToTeam)).toEqual([true, false, false]);
    expect(['a', 'b', 'c'].map(isViewerTeamGuest)).toEqual([false, true, false]);
    // A team created since the last read must not be reported as off-limits.
    expect(canWriteToTeam('new')).toBe(true);

    // Promoted: the membership SyncAction makes the client bootstrap again.
    gqlQuery.mockResolvedValue([{ role: 'member', teamId: 'b' }]);
    await act(async () => {
      runInAction(() => {
        storeHolder.current.clearEntityPools();
        storeHolder.current.teamStore.upsertMany([team('a'), team('b'), team('c')]);
      });
    });
    expect(['a', 'b', 'c'].map(canWriteToTeam)).toEqual([false, true, false]);
  });

  it('offers nothing until the first read has ended, and lets the server decide if it failed', async () => {
    let fail: (err: Error) => void = () => undefined;
    gqlQuery.mockReturnValue(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    clearViewerTeamRoles();
    await act(async () => {
      render(<Probe />);
    });
    expect(canWriteToTeam('a')).toBe(false);
    await act(async () => fail(new Error('offline')));
    expect(canWriteToTeam('a')).toBe(true);
  });

  it('keeps what it knows when the read fails', async () => {
    gqlQuery.mockResolvedValue([{ role: 'member', teamId: 'a' }]);
    await act(async () => {
      render(<Probe />);
    });
    gqlQuery.mockRejectedValue(new Error('offline'));
    await act(async () => {
      storeHolder.current.teamStore.upsertMany([team('d')]);
    });
    expect(canWriteToTeam('a')).toBe(true);
    expect(canWriteToTeam('b')).toBe(false);
  });
});
