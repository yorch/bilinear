import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { useTeamWideAccess } from './use-team-wide-access';

const viewer = vi.hoisted(() => ({ isGuest: false }));
const net = vi.hoisted(() => ({ gqlQuery: vi.fn() }));
vi.mock('@/hooks/use-org-role', () => ({ useOrgRole: () => viewer }));
vi.mock('@/lib/graphql', () => net);

const access = () => renderHook(() => useTeamWideAccess('t1')).result.current;

describe('useTeamWideAccess', () => {
  beforeEach(() => {
    clearViewerTeamRoles();
    viewer.isGuest = false;
  });

  it('waits for the roles, but not past a failed lookup', async () => {
    expect(access()).toBe('pending');
    net.gqlQuery.mockRejectedValue(new Error('offline'));
    await act(() => loadViewerTeamRoles(['t1']));
    expect(access()).toBe('allowed');
  });

  it.each([
    ['a member off the team', false, [], 'allowed'],
    ['a workspace guest off the team', true, [], 'refused'],
    ['a workspace guest on the team', true, [{ role: 'member', teamId: 't1' }], 'allowed'],
    ['a guest of the team', false, [{ role: 'guest', teamId: 't1' }], 'refused'],
  ])('%s', async (_name, isGuest, memberships, expected) => {
    viewer.isGuest = isGuest;
    net.gqlQuery.mockResolvedValue(memberships);
    await act(() => loadViewerTeamRoles(['t1']));
    expect(access()).toBe(expected);
  });
});
