'use client';

import { Plus } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import { DocumentList, useCreateDocument } from '@/components/documents/document-list';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/page-header';
import { PageSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useTranslations } from '@/hooks/use-translations';
import { useStore } from '@/providers/store-provider';

/**
 * Workspace-wide document index. Documents with no team (project docs) have no
 * team docs list to go back to; this is where they, and the back arrow of a
 * team-less document, land.
 */
const WorkspaceDocsPage = observer(function WorkspaceDocsPage() {
  const { documentStore, syncStore } = useStore();
  const t = useTranslations();
  useDocumentTitle(t('nav.docs'));
  const { create, creating } = useCreateDocument({});

  if (syncStore.status === 'bootstrapping' || syncStore.status === 'idle') {
    return <PageSkeleton />;
  }
  if (syncStore.status === 'error') {
    return <SyncErrorState message={t('documents.loadFailed')} />;
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <PageHeader
        actions={
          // The empty state offers the same button.
          documentStore.getRoots().length > 0 ? (
            <Button
              className="min-w-36"
              disabled={creating}
              onClick={() => void create()}
              size="sm"
            >
              <Plus className="h-3.5 w-3.5" />
              {creating ? t('documents.creating') : t('documents.newDocument')}
            </Button>
          ) : undefined
        }
        title={t('nav.docs')}
      />
      <div className="flex-1 overflow-y-auto">
        <DocumentList />
      </div>
    </div>
  );
});

export default WorkspaceDocsPage;
