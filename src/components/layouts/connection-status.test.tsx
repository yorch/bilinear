import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncStore } from '@/stores/sync-store';
import { ConnectionStatus } from './connection-status';
import { ConnectionToasts } from './connection-toasts';

const holder = vi.hoisted(() => ({}) as { syncStore: SyncStore });
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder }));
vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
const toast = vi.hoisted(() => ({ success: vi.fn(), warning: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));

beforeEach(() => {
  vi.clearAllMocks();
  holder.syncStore = new SyncStore();
  holder.syncStore.setStatus('connected');
  holder.syncStore.setWsConnected(true);
});

describe('connection status', () => {
  it('shows at once that the browser is offline, though the socket still looks open', () => {
    render(
      <>
        <ConnectionStatus />
        <ConnectionToasts />
      </>,
    );
    expect(screen.queryByRole('status')).toBeNull();

    act(() => holder.syncStore.setStatus('offline'));
    expect(screen.getByRole('status')).toHaveTextContent('sync.offline');
    expect(toast.warning).toHaveBeenCalledTimes(1);

    // The socket noticing later is not news.
    act(() => holder.syncStore.setWsConnected(false));
    expect(toast.warning).toHaveBeenCalledTimes(1);

    act(() => {
      holder.syncStore.setWsConnected(true);
      holder.syncStore.setStatus('connected');
    });
    expect(screen.queryByRole('status')).toBeNull();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
