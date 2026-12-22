import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuthHeader } from '@/components/auth/auth-header';
import { ForgetWorkspace } from '@/components/auth/forget-workspace';
import { SignOutButton } from '@/components/auth/sign-out-button';
import { Button } from '@/components/ui/button';
import { getServerTranslations } from '@/lib/i18n/server';
import { noAccessPath } from '@/lib/no-access';
import { titleMetadata } from '@/lib/page-metadata';
import { prisma } from '@/server/lib/prisma';
import { readSessionClaim } from '@/server/lib/session-claim';
import { UserService } from '@/server/services/user.service';

export async function generateMetadata() {
  return { ...(await titleMetadata('noAccess.title')), robots: { follow: false, index: false } };
}

/**
 * Where a signed-in visitor lands when a workspace won't open for them: they
 * were removed, it is suspended or closed, or there is no such workspace.
 *
 * Only someone who is or was a member learns which. Everyone else gets one
 * answer whether or not the workspace exists.
 */
export default async function NoAccessPage({
  searchParams,
}: {
  searchParams: Promise<{ workspace?: string | string[] }>;
}) {
  const { workspace: raw } = await searchParams;
  const workspace = (Array.isArray(raw) ? raw[0] : raw) ?? '';
  const claim = await readSessionClaim();
  if (!claim) {
    redirect(`/login?next=${encodeURIComponent(noAccessPath(workspace))}`);
  }

  const userService = new UserService(prisma);
  const [access, home, user, { t }] = await Promise.all([
    userService.explainAccess(claim.userId, workspace, claim),
    userService.getOrganizationForUser(claim.userId, claim),
    userService.findById(claim.userId),
    getServerTranslations(),
  ]);
  if (access.status === 'open') {
    redirect(`/${access.urlKey}`);
  }

  const copy =
    access.status === 'unknown'
      ? { subtitle: t('noAccess.unknown', { workspace }), title: t('noAccess.title') }
      : {
          subtitle: t(`noAccess.${access.status}`, { name: access.name }),
          title: t(`noAccess.${access.status}Title`, { name: access.name }),
        };

  return (
    <div className="flex flex-col gap-6">
      <ForgetWorkspace urlKey={workspace} />
      <AuthHeader brandMark subtitle={copy.subtitle} title={copy.title} />
      <div className="flex flex-col gap-2">
        {home && (
          <Button asChild>
            <Link href={`/${home.urlKey}`}>{t('noAccess.open', { name: home.name })}</Link>
          </Button>
        )}
        {!claim.ssoOrgId && (
          <Button asChild variant={home ? 'outline' : 'default'}>
            <Link href="/onboarding">{t('noAccess.create')}</Link>
          </Button>
        )}
        <SignOutButton email={user?.email ?? null} />
      </div>
    </div>
  );
}
