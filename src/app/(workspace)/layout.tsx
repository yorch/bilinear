import { ImpersonationBanner } from '@/components/admin/impersonation-banner';
import { AppShell } from '@/components/layouts/app-shell';
import { WorkspaceClient } from '@/components/layouts/workspace-client';
import { StoreProvider } from '@/providers/store-provider';
import { SyncProvider } from '@/providers/sync-provider';
import { readSessionClaim } from '@/server/lib/session-claim';

export default async function WorkspaceLayout({ children }: { children: React.ReactNode }) {
  const claim = await readSessionClaim();
  return (
    <StoreProvider>
      <SyncProvider session={claim ? { orgId: claim.orgId, userId: claim.userId } : null}>
        <WorkspaceClient>
          <ImpersonationBanner />
          <AppShell>{children}</AppShell>
        </WorkspaceClient>
      </SyncProvider>
    </StoreProvider>
  );
}
