'use client';

import { observer } from 'mobx-react-lite';
import { useParams } from 'next/navigation';
import { CycleListView } from '@/components/cycles/cycle-list-view';
import { TeamNotFound } from '@/components/layouts/workspace-not-found';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { PageSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useTranslations } from '@/hooks/use-translations';
import { useStore } from '@/providers/store-provider';

const TeamCyclesPage = observer(function TeamCyclesPage() {
  const t = useTranslations();
  useDocumentTitle(t('nav.cycles'));
  const { workspace, key: teamKey } = useParams<{
    workspace: string;
    key: string;
  }>();
  const { teamStore, syncStore } = useStore();

  const team = teamStore.findByKey(teamKey);

  const isLoading = syncStore.status === 'bootstrapping' || syncStore.status === 'idle';
  const hasError = syncStore.status === 'error';

  if (isLoading) {
    return <PageSkeleton />;
  }

  if (hasError) {
    return <SyncErrorState message={t('cycles.failedToLoad')} />;
  }

  if (!team) {
    return <TeamNotFound />;
  }

  return <CycleListView teamId={team.id} teamKey={teamKey} workspaceKey={workspace} />;
});

export default TeamCyclesPage;
