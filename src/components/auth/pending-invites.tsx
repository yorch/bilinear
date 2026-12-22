'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { enterWorkspace } from '@/hooks/use-organization-switch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlQuery } from '@/lib/graphql';
import { ORGANIZATION_INVITE_ACCEPT_MUTATION } from '@/lib/graphql-queries';
import { getErrorMessage } from '@/lib/utils';

export interface PendingInvite {
  id: string;
  organizationName: string;
}

/**
 * Invitations addressed to the signed-in person. Without this, someone who was
 * invited but signs in directly is asked to create a workspace instead.
 */
export function PendingInvites({ invites }: { invites: PendingInvite[] }) {
  const t = useTranslations();
  const [accepting, setAccepting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function accept(id: string) {
    setAccepting(id);
    setError(null);
    try {
      await enterWorkspace(
        await gqlQuery<Parameters<typeof enterWorkspace>[0]>(
          ORGANIZATION_INVITE_ACCEPT_MUTATION,
          { id },
          'organizationInviteAccept',
        ),
      );
    } catch (err) {
      setError(getErrorMessage(err, t('invite.acceptFailed')));
      setAccepting(null);
    }
  }

  return (
    <section
      aria-labelledby="pending-invites-title"
      className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 shadow-e1"
    >
      <div>
        <h2 className="text-sm font-semibold text-foreground" id="pending-invites-title">
          {t('auth.pendingInvites.title')}
        </h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('auth.pendingInvites.body')}</p>
      </div>
      <ul className="flex flex-col gap-2">
        {invites.map(invite => (
          <li className="flex items-center justify-between gap-3" key={invite.id}>
            <span className="min-w-0 truncate text-sm text-foreground">
              {invite.organizationName}
            </span>
            <Button
              aria-label={`${t('auth.pendingInvites.join')}: ${invite.organizationName}`}
              disabled={accepting !== null}
              onClick={() => void accept(invite.id)}
              size="sm"
              type="button"
            >
              {accepting === invite.id ? t('invite.accepting') : t('auth.pendingInvites.join')}
            </Button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="text-sm text-danger-subtle-foreground" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
