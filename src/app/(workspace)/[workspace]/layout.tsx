import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { WorkspaceMismatch } from '@/components/layouts/workspace-mismatch';
import {
  loginRedirectPath,
  REQUEST_PATH_HEADER,
  safePathUnder,
  withWorkspaceKey,
} from '@/lib/deep-link';
import { noAccessPath } from '@/lib/no-access';
import { sessionRenewalPath } from '@/lib/session-renewal';
import { ssoLoginPath } from '@/lib/sso-login';
import { PageHydrated } from '@/providers/page-hydrated';
import { prisma } from '@/server/lib/prisma';
import { hasRefreshCookie, readSessionClaim } from '@/server/lib/session-claim';
import { OrganizationService } from '@/server/services/organization.service';
import { UserService } from '@/server/services/user.service';

/**
 * Makes the `[workspace]` URL segment mean something.
 *
 * Before multi-org it was decorative: every route below it read its data
 * from the session's `orgId` claim and ignored the segment entirely, so
 * `/other-org/team/ENG` rendered *your* org's ENG team under someone else's
 * url key. Harmless while an account had exactly one workspace — the
 * segment could only ever be your own — but once a user can hold several,
 * a stale bookmark or a link from a colleague silently shows the wrong
 * tenant's data under the right tenant's URL.
 *
 * So the segment is now checked against the session:
 *
 * - **Match** — render the workspace.
 * - **Mismatch, and the viewer belongs to the org in the URL** — render an
 *   interstitial offering to switch. Deliberately *not* an automatic
 *   switch: re-issuing someone's session is a real side effect, and doing
 *   it because they followed a GET link is how you get a link that logs a
 *   user out of what they were doing. The interstitial is a client
 *   component, so it can read the full path and land the user on the exact
 *   page they were linked to.
 * - **Mismatch, but the session has no workspace it can open** (it was re-issued
 *   while its only one was suspended, or it was removed from the one it was in) —
 *   nothing to switch away from, so the session is renewed, which picks one.
 * - **The org enforces SSO and this session isn't from it, or this is an SSO
 *   session for a different org** — back to sign-in, with the reason and the
 *   path to return to.
 * - **Mismatch, and they don't belong to it (or it's archived/suspended)** —
 *   `/no-access`, which says what happened to someone who is or was a member and
 *   gives everyone else one answer: whether a given url key exists is not this
 *   page's news to give.
 */
export default async function WorkspaceGuardLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ workspace: string }>;
}) {
  const { workspace } = await params;
  const claim = await readSessionClaim();
  if (!claim) {
    // Keep the full deep path through sign-in. `src/proxy.ts` forwards it as a
    // header; the workspace root is the fallback if it is missing or unsafe.
    redirect(
      loginRedirectPath(
        (await headers()).get(REQUEST_PATH_HEADER),
        `/${workspace}`,
        `/${workspace}`,
      ),
    );
  }

  const urlOrg = await prisma.organization.findUnique({
    select: { id: true, name: true },
    where: { urlKey: workspace },
  });

  const userService = new UserService(prisma);
  const ssoRedirect = async (reason: 'bound' | 'required'): Promise<never> =>
    redirect(
      ssoLoginPath({
        next:
          safePathUnder((await headers()).get(REQUEST_PATH_HEADER), `/${workspace}`) ??
          `/${workspace}`,
        org: reason === 'required' ? workspace : null,
        reason,
      }),
    );

  // `extractAuthContext` refuses every request from such a session anyway; this
  // is what turns that into an explanation instead of an app that can't load.
  if (urlOrg && !claim.ssoOrgId && !claim.impersonatorId) {
    if (await userService.findSsoGate(claim.userId, urlOrg.id)) {
      await ssoRedirect('required');
    }
  }

  if (urlOrg && urlOrg.id === claim.orgId) {
    return (
      <>
        {children}
        <PageHydrated />
      </>
    );
  }

  // A key nobody holds may be one a workspace renamed away from. Follow it —
  // but only for a member, same as any other workspace the viewer can't see.
  if (!urlOrg) {
    const renamed = await new OrganizationService(prisma).findByRetiredUrlKey(workspace);
    if (renamed && (await userService.findUsableMembership(claim.userId, renamed.id, claim))) {
      redirect(
        withWorkspaceKey((await headers()).get(REQUEST_PATH_HEADER), renamed.urlKey) ??
          `/${renamed.urlKey}`,
      );
    }
  }

  // Whether or not they belong to the workspace asked for: answering
  // differently would tell this workspace's admins where else the user works.
  if (claim.ssoOrgId) {
    await ssoRedirect('bound');
  }

  const target = urlOrg
    ? await userService.findUsableMembership(claim.userId, urlOrg.id, claim)
    : null;

  if (!target) {
    redirect(noAccessPath(workspace));
  }

  // The session's own org is re-derived rather than trusted. Without a refresh
  // cookie there is nothing to renew, and the prompt below still works.
  const inUsableOrg =
    claim.impersonatorId ||
    (claim.orgId && (await userService.findUsableMembership(claim.userId, claim.orgId, claim)));
  if (!inUsableOrg && (await hasRefreshCookie())) {
    redirect(
      sessionRenewalPath(
        safePathUnder((await headers()).get(REQUEST_PATH_HEADER), `/${workspace}`) ??
          `/${workspace}`,
      ),
    );
  }

  return (
    <>
      <WorkspaceMismatch name={target.organization.name} organizationId={target.organization.id} />
      <PageHydrated />
    </>
  );
}
