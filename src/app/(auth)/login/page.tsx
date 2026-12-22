import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuthHeader } from '@/components/auth/auth-header';
import { LoginForm } from '@/components/auth/login-form';
import { getServerTranslations } from '@/lib/i18n/server';
import { titleMetadata } from '@/lib/page-metadata';
import { safeRelativePath } from '@/lib/safe-path';
import { LOGIN_RENEWAL_PARAM, sessionRenewalPath } from '@/lib/session-renewal';
import { parseSsoLoginReason } from '@/lib/sso-login';
import { getAuthProviderAvailability } from '@/server/lib/auth-providers';
import { getAppName } from '@/server/lib/branding';
import { prisma } from '@/server/lib/prisma';
import { hasRefreshCookie, readSessionClaim } from '@/server/lib/session-claim';
import { UserService } from '@/server/services/user.service';

export const generateMetadata = () => titleMetadata('meta.signIn');

/** The workspace an SSO session belongs to, while it can still open it. */
async function boundWorkspaceKey(): Promise<string | null> {
  const claim = await readSessionClaim();
  if (!claim?.ssoOrgId) {
    return null;
  }
  const membership = await new UserService(prisma).findUsableMembership(
    claim.userId,
    claim.ssoOrgId,
    claim,
  );
  return membership?.organization.urlKey ?? null;
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    next?: string | string[];
    [LOGIN_RENEWAL_PARAM]?: string | string[];
    sso?: string | string[];
  }>;
}) {
  // An already signed-in visitor has nothing to do here: send them on to where
  // they were headed (or the root, which resolves their workspace). Except when
  // sent here because that session isn't enough — see `ssoLoginPath`.
  const { next, [LOGIN_RENEWAL_PARAM]: renewal, sso } = await searchParams;
  const reason = parseSsoLoginReason(sso);
  const target = safeRelativePath(Array.isArray(next) ? next[0] : next) ?? '/';
  // A resubmitted sign-in whose first submit worked: they are where they meant to be.
  if (reason === 'used' && (await readSessionClaim())) {
    redirect(target);
  }
  // A failed renewal comes back marked, and is not tried again: the page that
  // asked for it would send a still signed-in visitor straight back here.
  if (!reason && !renewal) {
    if (await readSessionClaim()) {
      redirect(target);
    }
    // The access token lapses daily, the session doesn't: renew it instead of
    // asking them to sign in.
    if (await hasRefreshCookie()) {
      redirect(sessionRenewalPath(target));
    }
  }
  const [{ t }, appName, boundKey] = await Promise.all([
    getServerTranslations(),
    getAppName(),
    reason === 'bound' ? boundWorkspaceKey() : null,
  ]);
  return (
    <div className="flex flex-col gap-6">
      <AuthHeader
        brandMark
        subtitle={t('auth.signInSubtitle')}
        title={t('auth.signInTitle', { appName })}
      />
      <LoginForm providers={getAuthProviderAvailability()} />
      {boundKey && (
        <Link
          className="text-center text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
          href={`/${boundKey}`}
        >
          {t('auth.sso.backToWorkspace')}
        </Link>
      )}
    </div>
  );
}
