'use client';

import { observer } from 'mobx-react-lite';
import { useTranslations } from '@/hooks/use-translations';
import { useStore } from '@/providers/store-provider';
import type { SyncStore } from '@/stores/sync-store';

/**
 * Whether changes are reaching the server. The socket alone cannot say: when the
 * network drops without closing it, it looks connected until its heartbeat
 * times out.
 */
export function isLive(syncStore: SyncStore): boolean {
  return syncStore.wsConnected && syncStore.status !== 'offline';
}

/** True when the pill would render — lets a caller reserve (or skip) its slot. */
export function useShowConnectionStatus(): boolean {
  const { syncStore } = useStore();
  const bootstrapping = syncStore.status === 'idle' || syncStore.status === 'bootstrapping';
  return !isLive(syncStore) && !bootstrapping;
}

/**
 * Presentational pill surfacing the connection state syncStore already tracks. Renders nothing while connected or during initial
 * bootstrap. Transition toasts live in ConnectionToasts (always mounted in
 * WorkspaceClient) — this pill remounts on sidebar collapse toggles.
 */
export const ConnectionStatus = observer(function ConnectionStatus({
  compact = false,
}: {
  compact?: boolean;
}) {
  const { syncStore } = useStore();
  const t = useTranslations();

  const bootstrapping = syncStore.status === 'idle' || syncStore.status === 'bootstrapping';
  if (isLive(syncStore) || bootstrapping) {
    return null;
  }

  const label = syncStore.status === 'offline' ? t('sync.offline') : t('sync.reconnecting');

  return (
    <div
      className="flex items-center justify-center gap-1.5 rounded-full bg-warning-subtle px-2 py-0.5 text-[10px] font-medium text-warning-subtle-foreground"
      role="status"
      title={label}
    >
      <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-warning" />
      {compact ? <span className="sr-only">{label}</span> : label}
    </div>
  );
});
