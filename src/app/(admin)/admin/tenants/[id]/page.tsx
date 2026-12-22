'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { SuspendTenantDialog } from '@/components/admin/suspend-tenant-dialog';
import { SettingRow } from '@/components/settings/setting-row';
import { useSettingsEditor } from '@/components/settings/use-settings-editor';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { InlineRetry } from '@/components/shared/inline-retry';
import { Button } from '@/components/ui/button';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useFormatters } from '@/hooks/use-formatters';
import { useRetryableFetch } from '@/hooks/use-retryable-fetch';
import { useTranslations } from '@/hooks/use-translations';
import {
  deleteTenant,
  fetchTenant,
  type PlatformTenant,
  type PlatformTenantDetail,
  restoreTenant,
  startImpersonation,
  suspendTenant,
} from '@/lib/admin-api';
import { toast } from '@/lib/toast';
import { cn, getErrorMessage } from '@/lib/utils';

type TenantStatus = 'active' | 'suspended' | 'archived';

function statusOf(t: { archivedAt: string | null; suspendedAt: string | null }): TenantStatus {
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

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</p>
    </div>
  );
}

/**
 * This workspace's plan limits. Each row stores only itself, so a limit nobody
 * touched keeps following the platform setting.
 */
function TenantLimits({ tenantId }: { tenantId: string }) {
  const t = useTranslations();
  const { cause, change, error, loading, refetch, settings } = useSettingsEditor('org', tenantId);
  const limits = settings.filter(s => s.key.startsWith('limits.'));

  return (
    <section>
      <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        {t('admin.tenants.limits.title')}
      </h2>
      <p className="mt-0.5 mb-3 text-xs text-muted-foreground">
        {t('admin.tenants.limits.description')}
      </p>
      {loading ? (
        <RowsSkeleton count={5} />
      ) : error ? (
        <InlineRetry
          message={getErrorMessage(cause, t('config.loadError'))}
          onRetry={() => refetch()}
        />
      ) : (
        <div className="rounded-lg border border-border bg-card px-4">
          {limits.map(setting => (
            <SettingRow
              key={setting.key}
              onChange={value => change(setting, value)}
              scope="org"
              setting={setting}
              writable={setting.writable}
            />
          ))}
        </div>
      )}
    </section>
  );
}

export default function AdminTenantDetailPage() {
  const t = useTranslations();
  const { formatDate } = useFormatters();
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [suspendOpen, setSuspendOpen] = useState(false);

  // A missing tenant resolves to `null` rather than throwing, which keeps it
  // distinct from a failed request below: "no such tenant" is not retryable,
  // a transport or GraphQL error is.
  const {
    data: tenant,
    setData: setTenant,
    loading,
    error,
    cause,
    refetch: load,
  } = useRetryableFetch<PlatformTenantDetail | null>(() => fetchTenant(id), [id], null);

  useDocumentTitle(tenant?.name);

  // Merge the base fields a mutation returns back into the detail record so the
  // status badge/reason update without a second round trip.
  function mergeBase(updated: PlatformTenant) {
    setTenant(prev => (prev ? { ...prev, ...updated } : prev));
  }

  async function withBusy(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function handleSuspendConfirmed(reason: string | null) {
    setSuspendOpen(false);
    if (!tenant) {
      return;
    }
    await withBusy(async () => {
      mergeBase(await suspendTenant(tenant.id, reason));
      toast.success(t('admin.tenants.suspendedToast', { name: tenant.name }));
    });
  }

  async function handleRestore() {
    if (!tenant) {
      return;
    }
    await withBusy(async () => {
      const restored = await restoreTenant(tenant.id);
      mergeBase(restored);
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

  async function handleDelete() {
    if (!tenant) {
      return;
    }
    setConfirmingDelete(false);
    await withBusy(async () => {
      await deleteTenant(tenant.id);
      toast.success(t('admin.tenants.archivedToast', { name: tenant.name }));
      router.push('/admin/tenants');
    });
  }

  async function handleImpersonateOwner(ownerId: string) {
    if (!tenant) {
      return;
    }
    await withBusy(async () => {
      const urlKey = await startImpersonation(ownerId, tenant.id);
      window.location.href = `/${urlKey}`;
    });
  }

  if (loading) {
    return <p className="text-sm text-muted-foreground">{t('admin.tenants.loadingDetail')}</p>;
  }
  if (error || !tenant) {
    return (
      <div className="flex flex-col gap-4">
        {error ? (
          <InlineRetry
            message={getErrorMessage(cause, t('common.somethingWentWrong'))}
            onRetry={() => load()}
          />
        ) : (
          <p className="text-sm text-danger-subtle-foreground">{t('admin.tenants.notFound')}</p>
        )}
        <Link className="text-sm text-brand hover:underline" href="/admin/tenants">
          {t('admin.tenants.backToTenants')}
        </Link>
      </div>
    );
  }

  const status = statusOf(tenant);

  return (
    <div className="flex flex-col gap-6">
      <div>
        <Link className="text-xs text-muted-foreground hover:text-foreground" href="/admin/tenants">
          {t('admin.tenants.backBreadcrumb')}
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h1 className="text-lg font-semibold text-foreground">{tenant.name}</h1>
          <span
            className={cn(
              'rounded px-1.5 py-0.5 text-xs font-medium capitalize',
              STATUS_STYLES[status],
            )}
          >
            {t(`admin.tenants.status.${status}`)}
          </span>
          <span className="font-mono text-xs text-muted-foreground">
            {tenant.urlKey} · {tenant.dataRegion} · {t('admin.tenants.createdPrefix')}{' '}
            {formatDate(tenant.createdAt)}
          </span>
        </div>
        {tenant.suspendedReason ? (
          <p className="mt-1 text-xs text-warning-subtle-foreground wrap-anywhere">
            {t('admin.tenants.suspendedReasonLabel', { reason: tenant.suspendedReason })}
          </p>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {status !== 'active' ? (
          <Button disabled={busy} onClick={handleRestore} size="sm" type="button" variant="outline">
            {t('admin.tenants.restore')}
          </Button>
        ) : (
          <Button
            className="border-warning/40 text-warning-subtle-foreground hover:bg-warning-subtle"
            disabled={busy}
            onClick={() => setSuspendOpen(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t('admin.tenants.suspend')}
          </Button>
        )}
        {status !== 'archived' && (
          <Button
            className="border-danger/40 text-danger-subtle-foreground hover:bg-danger-subtle"
            disabled={busy}
            onClick={() => setConfirmingDelete(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            {t('admin.tenants.archive')}
          </Button>
        )}
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label={t('admin.tenants.statMembers')} value={tenant.memberCount} />
        <Stat label={t('admin.tenants.statIssues')} value={tenant.issueCount} />
        <Stat label={t('admin.tenants.statTeams')} value={tenant.teamCount} />
        <Stat label={t('admin.tenants.statProjects')} value={tenant.projectCount} />
      </div>

      <section>
        <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('admin.tenants.owners')}
        </h2>
        {tenant.owners.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('admin.tenants.noOwners')}</p>
        ) : (
          <div className="overflow-x-auto rounded-lg border border-border">
            <table className="w-full text-sm">
              <tbody className="divide-y divide-border">
                {tenant.owners.map(o => (
                  <tr className="bg-background" key={o.id}>
                    <td className="px-4 py-2">
                      <p className="font-medium text-foreground">{o.displayName}</p>
                      <p className="text-xs text-muted-foreground">{o.email}</p>
                    </td>
                    <td className="px-4 py-2 text-right">
                      <Button
                        disabled={busy || status !== 'active'}
                        onClick={() => handleImpersonateOwner(o.id)}
                        size="xs"
                        title={
                          status === 'active'
                            ? t('admin.tenants.impersonateOwnerActive')
                            : t('admin.tenants.impersonateOwnerInactive')
                        }
                        type="button"
                        variant="outline"
                      >
                        {t('admin.tenants.impersonate')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <TenantLimits tenantId={tenant.id} />
      <ConfirmDialog
        confirmLabel={t('admin.tenants.archive')}
        message={t('admin.tenants.archiveConfirm', { name: tenant.name })}
        onCancel={() => setConfirmingDelete(false)}
        onConfirm={handleDelete}
        open={confirmingDelete}
        requireText={tenant.urlKey}
        title={t('admin.tenants.archive')}
      />
      <SuspendTenantDialog
        name={tenant.name}
        onCancel={() => setSuspendOpen(false)}
        onConfirm={reason => void handleSuspendConfirmed(reason)}
        open={suspendOpen}
      />
    </div>
  );
}
