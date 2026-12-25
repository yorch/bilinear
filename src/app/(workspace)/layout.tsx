import { ImpersonationBanner } from '@/components/admin/impersonation-banner';
import { AppShell } from '@/components/layouts/app-shell';
import { WorkspaceClient } from '@/components/layouts/workspace-client';
import { ProductAnalytics } from '@/components/tracking/product-analytics';
import { StoreProvider } from '@/providers/store-provider';
import { SyncProvider } from '@/providers/sync-provider';
import { readSessionClaim } from '@/server/lib/session-claim';
import { getProductAnalytics } from '@/server/lib/tracking';

export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  const claim = await readSessionClaim();
  const productAnalytics = await getProductAnalytics(claim);
  return (
    <StoreProvider>
      <SyncProvider session={claim ? { orgId: claim.orgId, userId: claim.userId } : null}>
        {claim?.orgId && productAnalytics && (
          <ProductAnalytics
            config={productAnalytics}
            identity={{ orgId: claim.orgId, userId: claim.userId }}
          />
        )}
        <WorkspaceClient>
          <ImpersonationBanner />
          <AppShell>{children}</AppShell>
        </WorkspaceClient>
      </SyncProvider>
    </StoreProvider>
  );
}
