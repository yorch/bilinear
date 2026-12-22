import { redirect } from 'next/navigation';
import { Suspense } from 'react';
import { AuthHeader } from '@/components/auth/auth-header';
import { VerifyCodeForm } from '@/components/auth/verify-code-form';
import { getServerTranslations } from '@/lib/i18n/server';
import { titleMetadata } from '@/lib/page-metadata';
import { safeRelativePath } from '@/lib/safe-path';
import { prisma } from '@/server/lib/prisma';
import { readSessionClaim } from '@/server/lib/session-claim';
import { UserService } from '@/server/services/user.service';

export async function generateMetadata() {
  // The URL can carry the address and a one-time code: keep it out of indexes.
  return { ...(await titleMetadata('meta.verify')), robots: { follow: false, index: false } };
}

export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { email, next } = await searchParams;
  const address = typeof email === 'string' ? email.trim() : '';
  // Without an address there is nothing to verify the code against — a dead
  // end — so send the visitor back to the start.
  if (!address) {
    redirect('/login');
  }
  // Already signed in as this address (the mailed link opened a second time, or
  // Back after signing in): the code is spent, so go on instead of asking for it.
  // Another account's session stays put (the link is for switching), and so does
  // an SSO session, which is confined to one workspace until a sign-in like this.
  const claim = await readSessionClaim();
  if (claim && !claim.ssoOrgId) {
    const user = await new UserService(prisma).findById(claim.userId);
    if (user?.active && user.email.toLowerCase() === address.toLowerCase()) {
      redirect(safeRelativePath(typeof next === 'string' ? next : null) ?? '/');
    }
  }
  const { t } = await getServerTranslations();
  return (
    <div className="flex flex-col gap-6">
      <AuthHeader
        subtitle={t('auth.enterCodeSent', { email: address })}
        title={t('auth.checkYourEmail')}
      />
      <Suspense>
        <VerifyCodeForm />
      </Suspense>
    </div>
  );
}
