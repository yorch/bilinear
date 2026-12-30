'use client';

import { UserMinus, X } from 'lucide-react';
import { observer } from 'mobx-react-lite';
import Image from 'next/image';
import { useEffect, useState } from 'react';
import { InviteTeamsField } from '@/components/auth/invite-teams-field';
import { parseInviteEmails } from '@/components/auth/onboarding-steps';
import { ConfirmDialog } from '@/components/shared/confirm-dialog';
import { InlineRetry } from '@/components/shared/inline-retry';
import { RoleSelect } from '@/components/shared/role-select';
import { SectionHeader } from '@/components/shared/section-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SimpleSelect } from '@/components/ui/select';
import { RowsSkeleton } from '@/components/ui/skeleton';
import { UserAvatar } from '@/components/ui/user-avatar';
import { useFormatters } from '@/hooks/use-formatters';
import { pendingWriteCount, useOrganizationLeave } from '@/hooks/use-organization-switch';
import { useTranslations } from '@/hooks/use-translations';
import { gqlMutate, gqlQuery } from '@/lib/graphql';
import {
  ORGANIZATION_INVITE_CREATE_MUTATION,
  ORGANIZATION_INVITE_REVOKE_MUTATION,
  ORGANIZATION_INVITES_QUERY,
  ORGANIZATION_MEMBER_REMOVE_MUTATION,
  UPDATE_ORG_MEMBER_ROLE_MUTATION,
} from '@/lib/graphql-queries';
import { toast } from '@/lib/toast';
import { cn, getErrorMessage, TOUCH_TARGET } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

const ORG_ROLES = ['owner', 'admin', 'member', 'guest'] as const;
type OrgRole = (typeof ORG_ROLES)[number];

// Colour comes from `roleTone` (src/lib/role-badges.ts), shared with team
// member management; only the label keys are local.
const ROLE_LABEL_KEYS: Record<OrgRole, string> = {
  admin: 'settings.roles.admin',
  guest: 'settings.roles.guest',
  member: 'settings.roles.member',
  owner: 'settings.roles.owner',
};

interface PendingInvite {
  email: string;
  expiresAt: string;
  id: string;
  role: string;
  teams: Array<{ id: string; name: string }>;
}

interface OwnershipChange {
  name: string;
  role: OrgRole;
  userId: string;
}

interface RemovalTarget {
  name: string;
  userId: string;
}

interface MembersSectionProps {
  /** The current workspace's name, for the leave confirmation copy. */
  orgName: string;
}

/**
 * Workspace members: the roster with role editing, removal, pending
 * invitations, and the viewer's own "leave workspace" action.
 *
 * Owns its own data rather than taking it from the settings page, because
 * all three roster operations mutate the same two lists (a member removed
 * leaves the roster, an invitation accepted joins it) and threading that back
 * through the page's state would put the reconciliation logic a long way
 * from the mutations that cause it. Leaving lives here for the same reason —
 * whether it may be offered at all depends on the owner count in that roster.
 */
export const MembersSection = observer(function MembersSection({ orgName }: MembersSectionProps) {
  const { organizationMemberStore, syncStore, teamStore, userStore } = useStore();
  const hydrated = syncStore.status !== 'idle' && syncStore.status !== 'bootstrapping';
  const t = useTranslations();
  const { formatDate } = useFormatters();

  const [updatingRole, setUpdatingRole] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmingRemoval, setConfirmingRemoval] = useState<RemovalTarget | null>(null);

  const [invites, setInvites] = useState<PendingInvite[]>([]);
  const [invitesFailed, setInvitesFailed] = useState(false);
  const [invitesReloadKey, setInvitesReloadKey] = useState(0);
  const [inviteEmails, setInviteEmails] = useState('');
  /** Null until chosen. */
  const [pickedTeamIds, setPickedTeamIds] = useState<string[] | null>(null);
  const [inviteRole, setInviteRole] = useState<OrgRole>('member');
  const [inviting, setInviting] = useState(false);
  /** The pending invitation being revoked or sent again. */
  const [busyInvite, setBusyInvite] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<{ email: string; id: string } | null>(null);
  const [ownershipChange, setOwnershipChange] = useState<OwnershipChange | null>(null);

  // The roster comes from the sync pipeline, not a query of its own.
  //
  // It used to be fetched here and reconciled locally after each mutation,
  // which is why `organizationMemberRemove` and `organizationMemberUpdateRole`
  // emitted SyncActions that no client handled: a second admin's open tab kept
  // showing someone who had been removed until they reloaded. Bootstrap now
  // ships `organizationMembers` and `SyncManager` applies the live actions, so
  // every open tab converges — and the local reconciliation, its rollback
  // branch, and the load/retry state all disappear with it. A failed bootstrap
  // is already surfaced app-wide by `SyncErrorState`.
  const memberRoles = organizationMemberStore.rolesByUserId as Record<string, OrgRole>;

  const currentUserId = userStore.currentUser?.id ?? null;
  const viewerRole = currentUserId ? memberRoles[currentUserId] : undefined;
  const isOwner = viewerRole === 'owner';
  // Derived from the viewer's actual role rather than from whether an
  // admin-only query happened to succeed: a network failure on the invites
  // request must not silently strip an owner of their management controls.
  const canManage = viewerRole === 'owner' || viewerRole === 'admin';
  // The server refuses to let the last owner leave, so the UI doesn't offer
  // it — mirroring the guard rather than discovering it from a rejection.
  const isLastOwner = isOwner && organizationMemberStore.countByRole('owner') === 1;

  const [confirmingLeave, setConfirmingLeave] = useState<{ pendingWrites: number } | null>(null);
  const { leave, leaving } = useOrganizationLeave();

  async function leaveWorkspace() {
    try {
      await leave();
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.workspace.leaveError')));
    }
  }

  // Owner/admin-only, so it waits until the roster says the viewer can
  // manage — asking earlier would collect a guaranteed FORBIDDEN for
  // ordinary members and make a genuine failure unreadable.
  // biome-ignore lint/correctness/useExhaustiveDependencies: invitesReloadKey is the retry trigger
  useEffect(() => {
    if (!canManage) {
      return;
    }
    let cancelled = false;
    setInvitesFailed(false);
    gqlQuery<PendingInvite[]>(ORGANIZATION_INVITES_QUERY, {}, 'organizationInvites')
      .then(rows => {
        if (!cancelled) {
          setInvites(rows);
        }
      })
      .catch(() => {
        // The roster and the invite form are unaffected; only this list failed.
        if (!cancelled) {
          setInvitesFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canManage, invitesReloadKey]);

  const teams = [...teamStore.all].sort((a, b) => a.name.localeCompare(b.name));
  // With one team there is little doubt where they belong.
  const inviteTeamIds = pickedTeamIds ?? (teams.length === 1 ? [teams[0].id] : []);

  // Synced users intersected with the roster: a User row can linger in the
  // store after removal (nothing deletes Users), so membership decides who is
  // still in the workspace.
  const members = userStore.all.filter(u => memberRoles[u.id] !== undefined);

  // No optimistic apply and so no rollback: the server's SyncAction is what
  // moves the store, which means a rejected request (an admin attempting to
  // grant owner) simply never changes the displayed role. The previous code
  // wrote the new role locally and had to restore it by hand on failure.
  async function updateMemberRole(userId: string, role: OrgRole) {
    setUpdatingRole(userId);
    try {
      await gqlMutate(UPDATE_ORG_MEMBER_ROLE_MUTATION, { role, userId });
      toast.success(t('settings.workspace.memberRoleUpdated'));
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.workspace.memberRoleUpdateError')));
    } finally {
      setUpdatingRole(null);
    }
  }

  async function removeMember(target: RemovalTarget) {
    setRemoving(target.userId);
    try {
      await gqlMutate(ORGANIZATION_MEMBER_REMOVE_MUTATION, { userId: target.userId });
      toast.success(t('settings.workspace.removeMemberSuccess', { name: target.name }));
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.workspace.removeMemberFailed')));
    } finally {
      setRemoving(null);
    }
  }

  /** Handing ownership over, or taking it away, is asked about first. */
  function requestRoleChange(change: OwnershipChange, currentRole: OrgRole) {
    if (change.role === currentRole) {
      return;
    }
    if (change.role === 'owner' || currentRole === 'owner') {
      setOwnershipChange(change);
    } else {
      void updateMemberRole(change.userId, change.role);
    }
  }

  /** Creates the invitation, which replaces any earlier one to the same address. */
  async function createInvite(email: string, role: string, teamIds: string[]) {
    const { invite } = await gqlQuery<{ invite: PendingInvite }>(
      ORGANIZATION_INVITE_CREATE_MUTATION,
      { email, role, teamIds },
      'organizationInviteCreate',
    );
    setInvites(prev => [invite, ...prev.filter(i => i.email !== invite.email)]);
    return invite;
  }

  async function sendInvites(e: React.FormEvent) {
    e.preventDefault();
    const { invalid, valid } = parseInviteEmails(inviteEmails);
    if (invalid.length > 0) {
      toast.error(t('auth.setup.inviteInvalid', { emails: invalid.join(', ') }));
      return;
    }
    if (valid.length === 0) {
      return;
    }
    setInviting(true);
    const pending = new Map(invites.map(i => [i.email.toLowerCase(), i]));
    const sent: PendingInvite[] = [];
    const failed: string[] = [];
    let reason = '';
    for (const email of valid) {
      try {
        // Inviting someone again without choosing teams keeps the ones they had.
        const teamIds =
          inviteTeamIds.length > 0
            ? inviteTeamIds
            : (pending.get(email.toLowerCase())?.teams.map(team => team.id) ?? []);
        sent.push(await createInvite(email, inviteRole, teamIds));
      } catch (err) {
        failed.push(email);
        reason = getErrorMessage(err, t('settings.workspace.inviteFailed'));
      }
    }
    // Only what did not go out stays, so a retry doesn't send the rest again.
    setInviteEmails(failed.join(', '));
    setInviting(false);
    if (sent.length === 1) {
      const { email } = sent[0];
      toast.success(
        t(
          pending.has(email.toLowerCase())
            ? 'settings.workspace.inviteReplaced'
            : 'settings.workspace.inviteSent',
          { email },
        ),
      );
    } else if (sent.length > 1) {
      toast.success(t('settings.workspace.inviteSentMany', { count: sent.length }));
    }
    if (failed.length > 0) {
      toast.error(t('settings.workspace.inviteFailedFor', { emails: failed.join(', '), reason }));
    }
  }

  async function resendInvite(invite: PendingInvite) {
    setBusyInvite(invite.id);
    try {
      await createInvite(
        invite.email,
        invite.role,
        invite.teams.map(team => team.id),
      );
      toast.success(t('settings.workspace.inviteReplaced', { email: invite.email }));
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.workspace.inviteFailed')));
    } finally {
      setBusyInvite(null);
    }
  }

  async function revokeInvite(id: string) {
    setBusyInvite(id);
    try {
      await gqlMutate(ORGANIZATION_INVITE_REVOKE_MUTATION, { id });
      setInvites(prev => prev.filter(i => i.id !== id));
      toast.success(t('settings.workspace.inviteRevoked'));
    } catch (err) {
      toast.error(getErrorMessage(err, t('settings.workspace.inviteRevokeFailed')));
    } finally {
      setBusyInvite(null);
    }
  }

  return (
    <>
      <section>
        <div className="mb-4">
          <SectionHeader
            as="h2"
            count={hydrated ? members.length : undefined}
            title={t('settings.workspace.members')}
          />
        </div>
        <div className="rounded-lg border border-border bg-card overflow-hidden">
          {!hydrated ? (
            <RowsSkeleton className="px-5 py-4" count={2} />
          ) : members.length === 0 ? (
            <p className="px-5 py-4 text-sm text-muted-foreground">
              {t('settings.workspace.noMembersFound')}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {members.map(user => {
                const currentRole = memberRoles[user.id] ?? 'member';
                const isUpdating = updatingRole === user.id;
                // An owner row is only manageable by another owner, and
                // nobody removes themselves here — both mirror the server
                // guards so the UI can't offer an action that will fail.
                const manageable =
                  canManage && user.id !== currentUserId && (isOwner || currentRole !== 'owner');
                return (
                  <li className="flex items-center gap-3 px-5 py-3" key={user.id}>
                    {user.avatarUrl ? (
                      <Image
                        alt={user.displayName}
                        className="h-7 w-7 rounded-full object-cover shrink-0"
                        height={28}
                        src={user.avatarUrl}
                        unoptimized
                        width={28}
                      />
                    ) : (
                      <UserAvatar
                        size="md"
                        user={{
                          avatarBackgroundColor: user.avatarBgColor,
                          displayName: user.displayName,
                          initials: user.initials,
                        }}
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-foreground truncate">
                        {user.displayName}
                      </p>
                      <p className="text-xs text-muted-foreground truncate">{user.email}</p>
                    </div>
                    {!user.active && (
                      <Badge className="shrink-0" tone="muted">
                        {t('settings.workspace.inactive')}
                      </Badge>
                    )}
                    <RoleSelect
                      ariaLabel={t('settings.workspace.memberRole')}
                      className="shrink-0"
                      disabled={isUpdating || !manageable}
                      onChange={role =>
                        requestRoleChange(
                          { name: user.displayName, role: role as OrgRole, userId: user.id },
                          currentRole,
                        )
                      }
                      // Only an owner grants ownership; an owner's own row still
                      // has to show it.
                      options={ORG_ROLES.filter(
                        r => r !== 'owner' || isOwner || currentRole === 'owner',
                      ).map(r => ({ label: t(ROLE_LABEL_KEYS[r]), value: r }))}
                      value={currentRole}
                    />
                    {manageable && (
                      <button
                        aria-label={t('settings.workspace.removeMember')}
                        className={cn(
                          'shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50',
                          TOUCH_TARGET,
                        )}
                        disabled={removing === user.id}
                        onClick={() =>
                          setConfirmingRemoval({ name: user.displayName, userId: user.id })
                        }
                        title={t('settings.workspace.removeMember')}
                        type="button"
                      >
                        <UserMinus className="h-4 w-4" />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </section>

      {canManage && (
        <section>
          <div className="mb-4">
            <SectionHeader as="h2" title={t('settings.workspace.inviteMember')} />
          </div>
          <div className="rounded-lg border border-border bg-card divide-y divide-border">
            <form className="flex flex-wrap items-center gap-2 px-5 py-4" onSubmit={sendInvites}>
              <Input
                aria-label={t('settings.workspace.inviteMember')}
                autoCapitalize="none"
                className="min-w-0 flex-1"
                inputMode="email"
                onChange={e => setInviteEmails(e.target.value)}
                placeholder={t('settings.workspace.inviteEmailPlaceholder')}
                required
                spellCheck={false}
                value={inviteEmails}
              />
              <SimpleSelect
                ariaLabel={t('settings.workspace.memberRole')}
                className="w-32"
                onChange={role => setInviteRole(role as OrgRole)}
                options={ORG_ROLES.filter(r => r !== 'owner' || isOwner).map(r => ({
                  label: t(ROLE_LABEL_KEYS[r]),
                  value: r,
                }))}
                value={inviteRole}
              />
              <Button disabled={inviting || !inviteEmails.trim()} size="sm" type="submit">
                {inviting
                  ? t('settings.workspace.inviteSending')
                  : t('settings.workspace.inviteSend')}
              </Button>
              <InviteTeamsField
                hint={t('settings.workspace.inviteTeamsHint')}
                label={t('settings.workspace.inviteTeams')}
                onChange={setPickedTeamIds}
                teams={teams}
                value={inviteTeamIds}
              />
            </form>

            {invitesFailed && (
              <InlineRetry
                className="px-5 py-3"
                message={t('settings.workspace.invitesLoadError')}
                onRetry={() => setInvitesReloadKey(k => k + 1)}
              />
            )}

            {invites.length > 0 && (
              <div className="px-5 py-3">
                <p className="mb-2 text-xs font-medium text-muted-foreground">
                  {t('settings.workspace.invitePending')}
                </p>
                <ul className="flex flex-col gap-2">
                  {invites.map(invite => (
                    <li className="flex items-center gap-3" key={invite.id}>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-foreground [overflow-wrap:anywhere]">
                          {invite.email}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {t(ROLE_LABEL_KEYS[invite.role as OrgRole] ?? 'settings.roles.member')}
                          {' · '}
                          {t('settings.workspace.inviteExpires', {
                            date: formatDate(invite.expiresAt),
                          })}
                          {invite.teams.length > 0 &&
                            ` · ${invite.teams.map(team => team.name).join(', ')}`}
                        </p>
                      </div>
                      {(invite.role !== 'owner' || isOwner) && (
                        <Button
                          aria-label={`${t('settings.workspace.inviteResend')}: ${invite.email}`}
                          className="shrink-0"
                          disabled={busyInvite === invite.id}
                          onClick={() => void resendInvite(invite)}
                          size="xs"
                          type="button"
                          variant="ghost"
                        >
                          {t('settings.workspace.inviteResend')}
                        </Button>
                      )}
                      <button
                        aria-label={t('settings.workspace.inviteRevoke')}
                        className={cn(
                          'shrink-0 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50',
                          TOUCH_TARGET,
                        )}
                        disabled={busyInvite === invite.id}
                        onClick={() => setRevoking({ email: invite.email, id: invite.id })}
                        title={t('settings.workspace.inviteRevoke')}
                        type="button"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </section>
      )}

      {/*
        Leaving is the viewer's own action, so it sits apart from the roster
        rather than as a row action — the members list is where you act on
        *other* people, and the server refuses self-removal from there.

        Hidden for the last owner, mirroring the server's guard: an owner with
        no co-owner cannot leave, because that strands the workspace with
        nobody able to manage it. `isLastOwner` reads the roster the section
        already has, so it never offers an action the server will reject.
      */}
      {currentUserId && !isLastOwner && (
        <section>
          <div className="mb-4">
            <SectionHeader as="h2" title={t('settings.workspace.leaveTitle')} />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-card px-5 py-4">
            <p className="min-w-0 flex-1 text-xs text-muted-foreground">
              {t('settings.workspace.leaveDescription')}
            </p>
            <Button
              className="shrink-0 border-danger/40 text-danger-subtle-foreground hover:bg-danger-subtle"
              disabled={leaving}
              // The count is read when the dialog opens, not when it is
              // confirmed, so the warning matches what the user was shown.
              onClick={() => setConfirmingLeave({ pendingWrites: pendingWriteCount() })}
              size="sm"
              type="button"
              variant="outline"
            >
              {leaving ? t('settings.workspace.leaving') : t('settings.workspace.leave')}
            </Button>
          </div>
        </section>
      )}

      <ConfirmDialog
        confirmLabel={t('settings.workspace.inviteRevoke')}
        message={t('settings.workspace.inviteRevokeConfirm', { email: revoking?.email ?? '' })}
        onCancel={() => setRevoking(null)}
        onConfirm={() => {
          const invite = revoking;
          setRevoking(null);
          if (invite) {
            void revokeInvite(invite.id);
          }
        }}
        open={revoking !== null}
        title={t('settings.workspace.inviteRevoke')}
      />

      <ConfirmDialog
        confirmLabel={t('settings.workspace.leave')}
        message={
          // Queued offline writes are scoped to the session that enqueued
          // them and are deleted, not replayed, once a different session
          // hydrates the queue (TransactionQueue.hydrate) — the same reason
          // WorkspaceSwitcher warns before a switch. Leaving is worse: the
          // workspace those edits belong to is one the user can no longer
          // reach, so they are unrecoverable rather than merely dropped.
          confirmingLeave && confirmingLeave.pendingWrites > 0
            ? `${t('settings.workspace.leaveConfirm', { name: orgName })} ${t('settings.workspace.leavePendingWritesWarning')}`
            : t('settings.workspace.leaveConfirm', { name: orgName })
        }
        onCancel={() => setConfirmingLeave(null)}
        onConfirm={() => {
          setConfirmingLeave(null);
          void leaveWorkspace();
        }}
        open={confirmingLeave !== null}
        title={t('settings.workspace.leaveConfirmTitle')}
      />

      <ConfirmDialog
        confirmLabel={t('settings.workspace.ownershipConfirm')}
        message={t(
          ownershipChange?.role === 'owner'
            ? 'settings.workspace.ownershipGrantConfirm'
            : 'settings.workspace.ownershipRevokeConfirm',
          { name: ownershipChange?.name ?? '' },
        )}
        onCancel={() => setOwnershipChange(null)}
        onConfirm={() => {
          const change = ownershipChange;
          setOwnershipChange(null);
          if (change) {
            void updateMemberRole(change.userId, change.role);
          }
        }}
        open={ownershipChange !== null}
        title={t(
          ownershipChange?.role === 'owner'
            ? 'settings.workspace.ownershipGrantTitle'
            : 'settings.workspace.ownershipRevokeTitle',
          { name: ownershipChange?.name ?? '' },
        )}
      />

      <ConfirmDialog
        confirmLabel={t('settings.workspace.removeMember')}
        message={t('settings.workspace.removeMemberConfirm', {
          name: confirmingRemoval?.name ?? '',
        })}
        onCancel={() => setConfirmingRemoval(null)}
        onConfirm={() => {
          const target = confirmingRemoval;
          setConfirmingRemoval(null);
          if (target) {
            void removeMember(target);
          }
        }}
        open={confirmingRemoval !== null}
        title={t('settings.workspace.removeMemberConfirmTitle')}
      />
    </>
  );
});
