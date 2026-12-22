'use client';

import { lazy, Suspense } from 'react';
import { DetailPanelSkeleton } from '@/components/ui/skeleton';
import { loadIssueDetailPanel } from '@/lib/lazy-chunks';
import type { IssueDetailPanelProps } from './issue-detail-panel';

const IssueDetailPanel = lazy(() =>
  loadIssueDetailPanel().then(m => ({ default: m.IssueDetailPanel })),
);

/**
 * Lazy-loaded wrapper around IssueDetailPanel.
 * The panel is only needed when an issue is selected, so deferring the chunk
 * reduces the initial JS bundle for the team/issue-list pages.
 */
export function LazyIssueDetailPanel(props: IssueDetailPanelProps) {
  if (!props.issue) {
    return null;
  }

  return (
    <Suspense fallback={<DetailPanelSkeleton />}>
      <IssueDetailPanel {...props} />
    </Suspense>
  );
}
