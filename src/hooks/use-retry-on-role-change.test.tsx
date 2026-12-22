import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { GqlError } from '@/lib/graphql';
import { RootStore } from '@/stores/root-store';
import { useRetryOnRoleChange } from './use-retry-on-role-change';

const { holder } = vi.hoisted(() => ({ holder: {} as { store: RootStore } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));

const setRole = (role: string) =>
  act(() =>
    holder.store.organizationMemberStore.replaceAll([{ id: 'm', role, userId: 'me' }] as never),
  );

beforeEach(() => {
  holder.store = new RootStore();
  holder.store.userStore.setCurrentUserId('me');
  setRole('member');
});

it('asks again for a refused read once the viewer is promoted', () => {
  const refetch = vi.fn();
  renderHook(() => useRetryOnRoleChange(new GqlError('no', 'FORBIDDEN'), refetch));
  expect(refetch).not.toHaveBeenCalled();
  setRole('admin');
  expect(refetch).toHaveBeenCalledTimes(1);
});

it('leaves a read that worked, or failed otherwise, alone', () => {
  const refetch = vi.fn();
  renderHook(() => useRetryOnRoleChange(null, refetch));
  renderHook(() => useRetryOnRoleChange(new Error('offline'), refetch));
  setRole('admin');
  expect(refetch).not.toHaveBeenCalled();
});
