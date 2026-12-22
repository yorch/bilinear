'use client';

import { observer } from 'mobx-react-lite';
import { useParams } from 'next/navigation';
import { DocumentEditor } from '@/components/documents/document-editor';
import { SyncErrorState } from '@/components/shared/sync-error-state';
import { DetailPanelSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useTranslations } from '@/hooks/use-translations';
import { useStore } from '@/providers/store-provider';

const DocumentPage = observer(function DocumentPage() {
  const { id } = useParams<{ id: string; workspace: string }>();
  const { documentStore, syncStore } = useStore();
  const t = useTranslations();

  // Read before the early return below — hooks cannot run conditionally.
  const doc = documentStore.findById(id);
  useDocumentTitle(doc?.title);

  const isLoading = syncStore.status === 'bootstrapping' || syncStore.status === 'idle';

  if (isLoading) {
    return <DetailPanelSkeleton />;
  }
  // A cached document still renders; only an empty pool after a failed
  // bootstrap would otherwise read as "document not found".
  if (syncStore.status === 'error' && !doc) {
    return <SyncErrorState message={t('documents.loadFailed')} />;
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <DocumentEditor documentId={id} />
    </div>
  );
});

export default DocumentPage;
