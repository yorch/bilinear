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
import { hasRefreshCookie, readSessionClaim } from '@/server/lib/session-claim';

export const generateMetadata = () => titleMetadata('meta.signIn');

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
  if (!parseSsoLoginReason(sso)) {
    const target = safeRelativePath(Array.isArray(next) ? next[0] : next) ?? '/';
    if (await readSessionClaim()) {
      redirect(target);
    }
    // The access token lapses daily, the session doesn't: renew it instead of
    // asking them to sign in. A failed attempt comes back marked.
    if (!renewal && (await hasRefreshCookie())) {
      redirect(sessionRenewalPath(target));
    }
  }
  const [{ t }, appName] = await Promise.all([getServerTranslations(), getAppName()]);
  return (
    <div className="flex flex-col gap-6">
      <AuthHeader
        brandMark
        subtitle={t('auth.signInSubtitle')}
        title={t('auth.signInTitle', { appName })}
      />
      <LoginForm providers={getAuthProviderAvailability()} />
    </div>
  );
}
