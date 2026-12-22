'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { enterWorkspace } from '@/hooks/use-organization-switch';
import { useTranslations } from '@/hooks/use-translations';
import { signOut } from '@/lib/auth-session';
import { gqlQuery } from '@/lib/graphql';
import { ORGANIZATION_INVITE_ACCEPT_MUTATION } from '@/lib/graphql-queries';
import { createClientLogger } from '@/lib/logger';
import { getErrorMessage } from '@/lib/utils';

// Localized role names live under settings.roles; an unknown role (a value the
// server adds later) falls back to the raw string rather than a missing key.
const ROLE_LABEL_KEYS: Record<string, string> = {
  admin: 'settings.roles.admin',
  guest: 'settings.roles.guest',
  member: 'settings.roles.member',
  owner: 'settings.roles.owner',
};

const log = createClientLogger('InviteAcceptPanel');

interface InviteAcceptPanelProps {
  invitedEmail: string;
  inviterName: string | null;
  organizationName: string;
  role: string;
  token: string;
  /** The viewer's session came from another workspace's SSO and can't accept. */
  viewerBoundBySso?: boolean;
  /** Email of the signed-in viewer, or null when signed out. */
  viewerEmail: string | null;
}

export function InviteAcceptPanel({
  invitedEmail,
  inviterName,
  organizationName,
  role,
  token,
  viewerBoundBySso = false,
  viewerEmail,
}: InviteAcceptPanelProps) {
  const t = useTranslations();
  const roleKey = ROLE_LABEL_KEYS[role];
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);

  // Only the invited address can accept, so sign-in starts with it filled in.
  const signInHref = `/login?${new URLSearchParams({
    email: invitedEmail,
    next: `/invite/${token}`,
  }).toString()}`;

  // Mailbox capitalization isn't meaningful to people, and the server
  // compares case-insensitively too — matching that here keeps the UI from
  // claiming a mismatch the server would happily accept.
  const matches = viewerEmail?.toLowerCase() === invitedEmail.toLowerCase();

  async function handleAccept() {
    setAccepting(true);
    setError(null);
    try {
      const payload = await gqlQuery<Parameters<typeof enterWorkspace>[0]>(
        ORGANIZATION_INVITE_ACCEPT_MUTATION,
        { token },
        'organizationInviteAccept',
      );
      // Same handoff as switching workspaces: cookies, then a full document
      // load so the new org bootstraps from a clean cache.
      await enterWorkspace(payload);
    } catch (err) {
      log.error('Accept failed', err);
      setError(getErrorMessage(err, t('invite.acceptFailed')));
      setAccepting(false);
    }
  }

  // A wrong-account viewer can't use /login as-is (it would bounce them into
  // the workspace they are already in), so end the session first and come back
  // to this invitation through the sign-in form.
  async function handleSwitchAccount() {
    setSigningOut(true);
    try {
      await signOut();
    } catch (err) {
      log.error('Sign out failed', err);
    }
    window.location.assign(signInHref);
  }

  return (
    <div className="flex flex-col gap-4">
      <h1 className="text-balance text-2xl font-semibold tracking-tight text-foreground">
        {t('invite.title')}
      </h1>
      <div className="flex items-center gap-3 rounded-lg border border-border bg-card p-3 shadow-e1">
        <span
          aria-hidden="true"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-brand-border bg-brand-subtle text-sm font-semibold text-brand-subtle-foreground"
        >
          {organizationName.trim().charAt(0).toUpperCase()}
        </span>
        <span className="min-w-0 truncate text-sm font-semibold text-foreground">
          {organizationName}
        </span>
      </div>
      <p className="text-sm text-foreground-secondary">
        {inviterName
          ? t('invite.invitedBy', { inviter: inviterName, organization: organizationName })
          : t('invite.invitedTo', { organization: organizationName })}
      </p>
      <p className="text-sm text-muted-foreground">
        {t('invite.invitedAs', { role: roleKey ? t(roleKey) : role })}
      </p>

      {matches && !viewerBoundBySso ? (
        <Button disabled={accepting} onClick={() => void handleAccept()}>
          {accepting ? t('invite.accepting') : t('invite.accept')}
        </Button>
      ) : (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground" role="status">
            {viewerEmail
              ? matches
                ? t('invite.ssoSession', { email: invitedEmail })
                : t('invite.wrongAccount', { current: viewerEmail, email: invitedEmail })
              : t('invite.signInPrompt', { email: invitedEmail })}
          </p>
          {/* `next` brings them back here after signing in, so the invitation
              survives the detour instead of dumping them in a workspace. */}
          {viewerEmail ? (
            <Button disabled={signingOut} onClick={() => void handleSwitchAccount()}>
              {t('invite.signOutSwitch')}
            </Button>
          ) : (
            <Button asChild>
              <Link href={signInHref}>{t('invite.signInCta')}</Link>
            </Button>
          )}
        </div>
      )}

      {error && (
        <p className="text-sm text-danger-subtle-foreground" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
