import Link from 'next/link';
import { AuthHeader } from '@/components/auth/auth-header';
import { InviteAcceptPanel } from '@/components/auth/invite-accept-panel';
import { Button } from '@/components/ui/button';
import { getServerTranslations } from '@/lib/i18n/server';
import { titleMetadata } from '@/lib/page-metadata';
import { prisma } from '@/server/lib/prisma';
import { readSessionClaim } from '@/server/lib/session-claim';
import { OrganizationInviteService } from '@/server/services/organization-invite.service';

export async function generateMetadata() {
  // The invitation token is in the URL: keep it out of search indexes.
  return { ...(await titleMetadata('invite.title')), robots: { follow: false, index: false } };
}

/**
 * Invitation acceptance.
 *
 * Resolves the token server-side rather than through the GraphQL preview
 * query so the page renders its real state on first paint — an invitation is
 * usually opened from an email by someone with no session, and a
 * spinner-then-content flip is a poor first impression of a product they
 * haven't joined yet.
 *
 * The token is in the URL, which means it lands in browser history and any
 * referrer. That's the standard tradeoff for emailed links (magic-link
 * sign-in has it too), and it's bounded here by the invitation being
 * single-use, expiring, and — unlike a bearer link — useless without a session
 * whose email matches.
 */
export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const { t } = await getServerTranslations();

  const invites = new OrganizationInviteService(prisma);
  // Resolve the viewer's email so the panel can tell "sign in to accept"
  // apart from "you're signed in as the wrong person" — two states that look
  // identical from the client but need very different instructions.
  const [invite, claim] = await Promise.all([invites.findLiveByToken(token), readSessionClaim()]);

  if (!invite) {
    // Clicking the mailed link again after joining is not a dead end.
    const joined = claim ? await invites.findAcceptedBy(token, claim.userId) : null;
    if (joined) {
      return (
        <div className="flex flex-col gap-6">
          <AuthHeader
            brandMark
            subtitle={t('invite.alreadyAcceptedBody')}
            title={t('invite.alreadyAcceptedTitle', { organization: joined.name })}
          />
          <Button asChild>
            <Link href={`/${joined.urlKey}`}>{t('invite.openWorkspace')}</Link>
          </Button>
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-6">
        <AuthHeader brandMark subtitle={t('invite.expiredBody')} title={t('invite.expiredTitle')} />
        <Button asChild>
          <Link href="/login">{t('invite.goToSignIn')}</Link>
        </Button>
      </div>
    );
  }

  // Independent of each other once the invitation resolved.
  const [viewer, inviter] = await Promise.all([
    claim ? prisma.user.findUnique({ select: { email: true }, where: { id: claim.userId } }) : null,
    invite.invitedById
      ? prisma.user.findUnique({
          select: { displayName: true, name: true },
          where: { id: invite.invitedById },
        })
      : null,
  ]);

  return (
    <InviteAcceptPanel
      invitedEmail={invite.email}
      inviterName={inviter?.displayName ?? inviter?.name ?? null}
      organizationName={invite.organization.name}
      role={invite.role}
      token={token}
      viewerBoundBySso={Boolean(claim?.ssoOrgId)}
      viewerEmail={viewer?.email ?? null}
    />
  );
}
