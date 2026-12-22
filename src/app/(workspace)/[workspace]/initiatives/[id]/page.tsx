'use client';

import { observer } from 'mobx-react-lite';
import { useParams } from 'next/navigation';
import { InitiativeDetail } from '@/components/initiatives/initiative-detail';
import { InitiativeHealthProvider } from '@/components/initiatives/initiative-health-badge';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { DetailPanelSkeleton } from '@/components/ui/skeleton';
import { useTranslations } from '@/hooks/use-translations';
import { useStore } from '@/providers/store-provider';

const InitiativePage = observer(function InitiativePage() {
  const { id, workspace } = useParams<{ id: string; workspace: string }>();
  const { syncStore } = useStore();
  const t = useTranslations();

  if (syncStore.status === 'bootstrapping' || syncStore.status === 'idle') {
    return <DetailPanelSkeleton />;
  }
  if (syncStore.status === 'error') {
    return <SyncErrorState message={t('initiatives.page.failedToLoad')} />;
  }
  return (
    <InitiativeHealthProvider>
      <InitiativeDetail initiativeId={id} workspace={workspace} />
    </InitiativeHealthProvider>
  );
});

export default InitiativePage;
