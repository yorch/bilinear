'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { AdminListFooter } from '@/components/admin/admin-list-footer';
import { SuspendTenantDialog } from '@/components/admin/suspend-tenant-dialog';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { InlineRetry } from '@/components/shared/inline-retry';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { EmptyState } from '@/components/ui/empty-state';
import { Input } from '@/components/ui/input';
import { ScrollX } from '@/components/ui/scroll-x';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useFormatters } from '@/hooks/use-formatters';
import { useLoadMore } from '@/hooks/use-load-more';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import {
  type AdminPage,
  deleteTenant,
  emptyAdminPage,
  fetchTenants,
  type PlatformTenant,
  restoreTenant,
  suspendTenant,
} from '@/lib/admin-api';
import { toast } from '@/lib/toast';
import { cn, getErrorMessage, TOUCH_ROW } from '@/lib/utils';

type TenantStatus = 'active' | 'suspended' | 'archived';

function statusOf(t: PlatformTenant): TenantStatus {
  if (t.archivedAt) {
    return 'archived';
  }
  if (t.suspendedAt) {
    return 'suspended';
  }
  return 'active';
}

const STATUS_STYLES: Record<TenantStatus, string> = {
  active: 'bg-success-subtle text-success-subtle-foreground',
  archived: 'bg-muted text-muted-foreground',
  suspended: 'bg-warning-subtle text-warning-subtle-foreground',
};

function TenantsInner() {
  const t = useTranslations();
  useDocumentTitle(t('admin.nav.tenants'));
  const { formatDate } = useFormatters();
  const searchParams = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const [applied, setApplied] = useState(searchParams.get('q') ?? '');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<PlatformTenant | null>(null);
  const [suspending, setSuspending] = useState<PlatformTenant | null>(null);

  const {
    data: page,
    setData: setPage,
    loading,
    error,
    cause,
    refetch: load,
  } = useRetryableFetch<AdminPage<PlatformTenant>>(
    () => fetchTenants(applied, includeArchived),
    [applied, includeArchived],
    emptyAdminPage<PlatformTenant>(),
  );
  const tenants = page.items;

  function setTenants(update: (prev: PlatformTenant[]) => PlatformTenant[]) {
    setPage(prev => ({ ...prev, items: update(prev.items) }));
  }

  const { loadMore: handleLoadMore, loadingMore } = useLoadMore<AdminPage<PlatformTenant>>({
    fetchMore: cursor => fetchTenants(applied, includeArchived, cursor),
    merge: (prev, next) => ({ ...next, items: [...prev.items, ...next.items] }),
    onError: e => toast.error(getErrorMessage(e, t('common.somethingWentWrong'))),
    page,
    resetKey: `${applied}\u0000${includeArchived}`,
    setPage,
  });

  function replaceRow(updated: PlatformTenant) {
    setTenants(prev => prev.map(t => (t.id === updated.id ? updated : t)));
  }

  async function withBusy(id: string, fn: () => Promise<void>) {
    setBusyId(id);
    try {
      await fn();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusyId(null);
    }
  }

  async function handleSuspendConfirmed(tenant: PlatformTenant, reason: string | null) {
    setSuspending(null);
    await withBusy(tenant.id, async () => {
      replaceRow(await suspendTenant(tenant.id, reason));
      toast.success(t('admin.tenants.suspendedToast', { name: tenant.name }));
    });
  }

  async function handleRestore(tenant: PlatformTenant) {
    await withBusy(tenant.id, async () => {
      const restored = await restoreTenant(tenant.id);
      replaceRow(restored);
      toast.success(
        t(
          restored.suspendedAt
            ? 'admin.tenants.restoredSuspendedToast'
            : 'admin.tenants.restoredToast',
          {
            name: tenant.name,
          },
        ),
      );
    });
  }

  async function handleDelete(tenant: PlatformTenant) {
    await withBusy(tenant.id, async () => {
      const updated = await deleteTenant(tenant.id);
      if (includeArchived) {
        replaceRow(updated);
      } else {
        setTenants(prev => prev.filter(x => x.id !== tenant.id));
      }
      toast.success(t('admin.tenants.archivedToast', { name: tenant.name }));
    });
  }

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-lg font-semibold text-foreground">{t('admin.tenants.title')}</h1>
        <p className="mt-1 text-xs text-muted-foreground">{t('admin.tenants.subtitle')}</p>
      </div>

      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={e => {
          e.preventDefault();
          setApplied(query);
        }}
      >
        <Input
          aria-label={t('admin.tenants.searchPlaceholder')}
          className="w-full sm:w-64"
          onChange={e => setQuery(e.target.value)}
          placeholder={t('admin.tenants.searchPlaceholder')}
          type="search"
          value={query}
        />
        <Button size="sm" type="submit">
          {t('common.search')}
        </Button>
        <label
          className={cn('ml-2 flex items-center gap-1.5 text-muted-foreground text-xs', TOUCH_ROW)}
          htmlFor="include-archived"
        >
          <Checkbox
            checked={includeArchived}
            id="include-archived"
            onChange={e => setIncludeArchived(e.target.checked)}
          />
          {t('admin.tenants.includeArchived')}
        </label>
      </form>

      {loading ? (
        <RowsSkeleton count={5} />
      ) : error ? (
        <InlineRetry
          message={getErrorMessage(cause, t('common.somethingWentWrong'))}
          onRetry={() => load()}
        />
      ) : tenants.length === 0 ? (
        <EmptyState size="compact" title={t('admin.tenants.empty')} />
      ) : (
        <ScrollX className="rounded-lg border border-border">
          <table className="w-full text-sm max-md:block md:min-w-[44rem]">
            <thead className="max-md:hidden">
              <tr className="border-b border-border bg-muted text-left text-xs font-medium text-muted-foreground">
                <th className="px-4 py-2">{t('admin.tenants.colOrganization')}</th>
                <th className="px-4 py-2">{t('admin.tenants.colStatus')}</th>
                <th className="px-4 py-2 text-right">{t('admin.tenants.colMembers')}</th>
                <th className="px-4 py-2 text-right">{t('admin.tenants.colIssues')}</th>
                <th className="px-4 py-2">{t('admin.tenants.colCreated')}</th>
                <th className="px-4 py-2 text-right">{t('admin.tenants.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border max-md:block">
              {tenants.map(tenant => {
                const status = statusOf(tenant);
                return (
                  <tr className="bg-background max-md:block max-md:py-2" key={tenant.id}>
                    <td className="px-4 py-2 max-md:block max-md:py-1">
                      <Link
                        className="font-medium text-brand hover:underline"
                        href={`/admin/tenants/${tenant.id}`}
                      >
                        {tenant.name}
                      </Link>
                      <p className="font-mono text-xs text-muted-foreground">
                        {tenant.urlKey} · {tenant.dataRegion}
                      </p>
                      {tenant.suspendedReason ? (
                        <p className="mt-0.5 text-xs text-warning-subtle-foreground wrap-anywhere">
                          {tenant.suspendedReason}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-4 py-2 max-md:block max-md:py-1">
                      <span
                        className={cn(
                          'rounded px-1.5 py-0.5 text-xs font-medium capitalize',
                          STATUS_STYLES[status],
                        )}
                      >
                        {t(`admin.tenants.status.${status}`)}
                      </span>
                    </td>
                    <td
                      className="px-4 py-2 text-right tabular-nums text-muted-foreground max-md:block max-md:py-1 max-md:text-left max-md:before:mr-2 max-md:before:content-[attr(data-label)]"
                      data-label={t('admin.tenants.colMembers')}
                    >
                      {tenant.memberCount}
                    </td>
                    <td
                      className="px-4 py-2 text-right tabular-nums text-muted-foreground max-md:block max-md:py-1 max-md:text-left max-md:before:mr-2 max-md:before:content-[attr(data-label)]"
                      data-label={t('admin.tenants.colIssues')}
                    >
                      {tenant.issueCount}
                    </td>
                    <td
                      className="px-4 py-2 text-xs text-muted-foreground max-md:block max-md:py-1 max-md:text-left max-md:before:mr-2 max-md:before:content-[attr(data-label)]"
                      data-label={t('admin.tenants.colCreated')}
                    >
                      {formatDate(tenant.createdAt)}
                    </td>
                    <td className="px-4 py-2 max-md:block max-md:py-1">
                      <div className="flex flex-wrap justify-end gap-1.5 whitespace-nowrap max-md:justify-start">
                        {status !== 'active' ? (
                          <Button
                            disabled={busyId === tenant.id}
                            onClick={() => handleRestore(tenant)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {t('admin.tenants.restore')}
                          </Button>
                        ) : (
                          <Button
                            className="border-warning/40 text-warning-subtle-foreground hover:bg-warning-subtle"
                            disabled={busyId === tenant.id}
                            onClick={() => setSuspending(tenant)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {t('admin.tenants.suspend')}
                          </Button>
                        )}
                        {status !== 'archived' && (
                          <Button
                            className="border-danger/40 text-danger-subtle-foreground hover:bg-danger-subtle"
                            disabled={busyId === tenant.id}
                            onClick={() => setConfirmingDelete(tenant)}
                            size="xs"
                            type="button"
                            variant="outline"
                          >
                            {t('admin.tenants.archive')}
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollX>
      )}
      {!loading && !error && tenants.length > 0 && (
        <AdminListFooter
          hasMore={page.hasMore}
          loadingMore={loadingMore}
          onLoadMore={() => void handleLoadMore()}
          shown={tenants.length}
          total={page.total}
        />
      )}
      <ConfirmDialog
        confirmLabel={t('admin.tenants.archive')}
        message={t('admin.tenants.archiveConfirm', { name: confirmingDelete?.name ?? '' })}
        onCancel={() => setConfirmingDelete(null)}
        onConfirm={() => {
          if (confirmingDelete) {
            void handleDelete(confirmingDelete);
          }
          setConfirmingDelete(null);
        }}
        open={confirmingDelete !== null}
        requireText={confirmingDelete?.urlKey}
        title={t('admin.tenants.archive')}
      />
      <SuspendTenantDialog
        name={suspending?.name ?? ''}
        onCancel={() => setSuspending(null)}
        onConfirm={reason => {
          if (suspending) {
            void handleSuspendConfirmed(suspending, reason);
          }
        }}
        open={suspending !== null}
      />
    </div>
  );
}

export default function AdminTenantsPage() {
  return (
    <Suspense fallback={<RowsSkeleton count={5} />}>
      <TenantsInner />
    </Suspense>
  );
}
