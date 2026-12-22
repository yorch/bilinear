'use client';

import { ChevronRight } from 'lucide-react';
import { Fragment, useState } from 'react';
import {
  platformAuditAction,
  platformAuditDetail,
  platformAuditTargetType,
} from '@/components/admin/platform-audit';
import { InlineRetry } from '@/components/shared/inline-retry';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useFormatters } from '@/hooks/use-formatters';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import { fetchAuditLog, type PlatformAuditEntry } from '@/lib/admin-api';
import { cn, getErrorMessage } from '@/lib/utils';

interface AuditPage {
  entries: PlatformAuditEntry[];
  hasMore: boolean;
  nextCursor: string | null;
}

export default function AdminAuditPage() {
  const t = useTranslations();
  useDocumentTitle(t('admin.audit.title'));
  const { formatDateTime } = useFormatters();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  // Only the first page goes through useRetryableFetch — it owns the
  // cancelled-flag/stale-response state machine this page used to hand-roll.
  // "Load more" appends through `setPage` and keeps its own error, since a
  // failed page 3 must not blank the two pages already on screen.
  //
  // The cursor lives inside the fetched value rather than in its own state so it
  // is covered by the hook's monotonic request-id guard — held separately, a
  // stale response would have its entries discarded but its cursor kept, and the
  // next "Load more" would page from the wrong place.
  const {
    data: page,
    setData: setPage,
    loading,
    error,
    cause,
    refetch: reload,
  } = useRetryableFetch<AuditPage>(
    async () => {
      setPageError(null);
      return await fetchAuditLog(null);
    },
    [],
    { entries: [], hasMore: false, nextCursor: null },
  );

  const { entries, hasMore, nextCursor } = page;

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) {
      return;
    }
    setLoadingMore(true);
    try {
      const next = await fetchAuditLog(nextCursor);
      setPage(prev => ({
        entries: [...prev.entries, ...next.entries],
        hasMore: next.hasMore,
        nextCursor: next.nextCursor,
      }));
      setPageError(null);
    } catch (e) {
      setPageError((e as Error).message);
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-semibold text-foreground">{t('admin.audit.title')}</h1>
        <p className="mt-1 text-xs text-muted-foreground">{t('admin.audit.subtitle')}</p>
      </div>

      {loading ? (
        <RowsSkeleton count={5} />
      ) : error ? (
        <InlineRetry
          message={getErrorMessage(cause, t('common.somethingWentWrong'))}
          onRetry={() => reload()}
        />
      ) : entries.length === 0 ? (
        <EmptyState size="compact" title={t('admin.audit.empty')} />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full min-w-[36rem] text-sm">
            <thead>
              <tr className="border-b border-border bg-muted text-left text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2">{t('admin.audit.colAction')}</th>
                <th className="px-4 py-2">{t('admin.audit.colAdmin')}</th>
                <th className="px-4 py-2">{t('admin.audit.colTarget')}</th>
                <th className="px-4 py-2">{t('admin.audit.colWhen')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {entries.map(entry => {
                const open = expandedId === entry.id;
                const detail = platformAuditDetail(t, entry);
                const hasMetadata = Object.keys(entry.metadata ?? {}).length > 0;
                return (
                  <Fragment key={entry.id}>
                    <tr className="bg-background">
                      <td className="px-4 py-2 text-xs">
                        <div className="flex items-start gap-1.5">
                          {hasMetadata ? (
                            <button
                              aria-expanded={open}
                              aria-label={t('admin.audit.toggleDetails')}
                              className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
                              onClick={() => setExpandedId(open ? null : entry.id)}
                              type="button"
                            >
                              <ChevronRight
                                className={cn(
                                  'h-3.5 w-3.5 transition-transform',
                                  open && 'rotate-90',
                                )}
                              />
                            </button>
                          ) : (
                            <span className="w-3.5 shrink-0" />
                          )}
                          <div className="min-w-0">
                            <p className="font-medium text-foreground" title={entry.action}>
                              {platformAuditAction(t, entry.action)}
                            </p>
                            {detail && (
                              // Not `break-words`: that leaves the cell's minimum width at the
                              // longest word, which pushes the other columns out of view.
                              <p className="wrap-anywhere text-muted-foreground">{detail}</p>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-2">
                        {entry.actor ? (
                          <div>
                            <p className="text-xs font-medium text-foreground">
                              {entry.actor.displayName}
                            </p>
                            <p className="text-xs text-muted-foreground">{entry.actor.email}</p>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2 text-xs text-muted-foreground">
                        {entry.targetType ? (
                          <>
                            {platformAuditTargetType(t, entry.targetType)}
                            {entry.targetId ? (
                              <span className="ml-1 text-foreground" title={entry.targetId}>
                                {entry.targetName ?? entry.targetId.slice(0, 8)}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <span className="text-foreground-faint">—</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-4 py-2 text-xs text-muted-foreground">
                        {formatDateTime(entry.createdAt)}
                      </td>
                    </tr>
                    {open && (
                      <tr className="bg-muted/40">
                        <td className="px-4 py-2" colSpan={4}>
                          <pre className="overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-foreground-secondary">
                            {JSON.stringify(entry.metadata, null, 2)}
                          </pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {pageError && (
        <InlineRetry className="justify-center" message={pageError} onRetry={handleLoadMore} />
      )}

      {hasMore && (
        <div className="flex justify-center">
          <Button
            disabled={loadingMore}
            onClick={handleLoadMore}
            size="sm"
            type="button"
            variant="outline"
          >
            {loadingMore ? t('common.loading') : t('admin.audit.loadMore')}
          </Button>
        </div>
      )}
    </div>
  );
}
