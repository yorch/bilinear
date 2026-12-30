import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';

HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

const holder = vi.hoisted(() => ({ store: {} as RootStore }));
const net = vi.hoisted(() => ({ gqlMutate: vi.fn(), gqlQuery: vi.fn() }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ formatDate: String }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/graphql', async original => ({
  ...(await original<typeof import('@/lib/graphql')>()),
  ...net,
}));

import { MembersSection } from './members-section';

function signIn(role: string) {
  holder.store = new RootStore();
  runInAction(() => {
    const { organizationMemberStore, syncStore, teamStore, userStore } = holder.store;
    syncStore.status = 'connected';
    userStore.upsertMany([
      {
        active: true,
        avatarBgColor: '#112233',
        displayName: 'Me',
        email: 'me@x.com',
        id: 'me',
        initials: 'M',
      },
      {
        active: true,
        avatarBgColor: '#112233',
        displayName: 'Bo',
        email: 'bo@x.com',
        id: 'bo',
        initials: 'B',
      },
    ] as never);
    userStore.setCurrentUserId('me');
    organizationMemberStore.upsertMany([
      { id: 'm1', role, userId: 'me' },
      { id: 'm2', role: 'member', userId: 'bo' },
    ] as never);
    teamStore.upsertMany([
      { createdAt: '1', id: 't1', key: 'ENG', name: 'Eng', private: false },
      { createdAt: '2', id: 't2', key: 'OPS', name: 'Ops', private: false },
    ] as never);
  });
}

const row = () => within(screen.getByText('Bo').closest('li') as HTMLElement);

/** The roles offered for Bo, with the list left open. */
function openRoles() {
  fireEvent.click(row().getByRole('button', { name: /memberRole/ }));
  return screen.getAllByRole('option').map(option => option.textContent);
}
const pickRole = (name: string) => {
  openRoles();
  fireEvent.click(screen.getByRole('option', { name }));
};

describe('MembersSection', () => {
  beforeEach(() => {
    net.gqlQuery.mockReset().mockResolvedValue([]);
    net.gqlMutate.mockReset().mockResolvedValue({});
  });

  it('does not offer an admin a role only an owner can grant', () => {
    signIn('admin');
    render(<MembersSection orgName="Acme" />);
    expect(openRoles()).toEqual([
      'settings.roles.admin',
      'settings.roles.member',
      'settings.roles.guest',
    ]);
  });

  it('asks before handing over ownership, and not before any other change', async () => {
    signIn('owner');
    render(<MembersSection orgName="Acme" />);
    pickRole('settings.roles.owner');
    expect(net.gqlMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('settings.workspace.ownershipConfirm'));
    expect(net.gqlMutate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(net.gqlMutate.mock.calls[0][1])).toContain('owner');

    net.gqlMutate.mockClear();
    await waitFor(() => expect(row().getByRole('button', { name: /memberRole/ })).toBeEnabled());
    pickRole('settings.roles.guest');
    expect(net.gqlMutate).toHaveBeenCalledTimes(1);
  });

  it('invites several addresses into the picked team, and keeps the ones that failed', async () => {
    signIn('owner');
    net.gqlQuery.mockImplementation(async (_q: string, vars: { email?: string }) => {
      if (!vars.email) {
        return [];
      }
      if (vars.email === 'no@x.com') {
        throw new Error('nope');
      }
      return {
        invite: { email: vars.email, expiresAt: '', id: vars.email, role: 'member', teams: [] },
      };
    });
    render(<MembersSection orgName="Acme" />);
    const input = await screen.findByLabelText<HTMLInputElement>('settings.workspace.inviteMember');
    fireEvent.change(input, { target: { value: 'a@x.com, no@x.com' } });
    fireEvent.click(screen.getByLabelText('Eng'));
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(input.value).toBe('no@x.com'));
    expect(net.gqlQuery).toHaveBeenCalledWith(
      expect.stringContaining('organizationInviteCreate'),
      { email: 'a@x.com', role: 'member', teamIds: ['t1'] },
      'organizationInviteCreate',
    );
    expect(screen.getByText('a@x.com')).toBeInTheDocument();
  });

  it('keeps the teams of a pending invitation that is sent again without picking any', async () => {
    signIn('owner');
    const pending = {
      email: 'a@x.com',
      expiresAt: '',
      id: 'i1',
      role: 'member',
      teams: [{ id: 't2', name: 'Ops' }],
    };
    net.gqlQuery.mockImplementation(async (_q: string, vars: { email?: string }) =>
      vars.email ? { invite: { ...pending, email: vars.email } } : [pending],
    );
    render(<MembersSection orgName="Acme" />);
    await screen.findByText('a@x.com');
    const input = screen.getByLabelText<HTMLInputElement>('settings.workspace.inviteMember');
    fireEvent.change(input, { target: { value: 'A@x.com new@x.com' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(input.value).toBe(''));
    const sent = net.gqlQuery.mock.calls.map(call => call[1]).filter(vars => vars.email);
    expect(sent).toEqual([
      { email: 'A@x.com', role: 'member', teamIds: ['t2'] },
      { email: 'new@x.com', role: 'member', teamIds: [] },
    ]);
  });
});

describe('revoking an invitation', () => {
  it('asks first', async () => {
    net.gqlMutate.mockReset().mockResolvedValue({});
    net.gqlQuery
      .mockReset()
      .mockImplementation((_query: string, _vars: unknown, field: string) =>
        Promise.resolve(
          field === 'organizationInvites'
            ? [{ email: 'new@x.com', expiresAt: '1', id: 'inv', role: 'member', teams: [] }]
            : [],
        ),
      );
    signIn('owner');
    render(<MembersSection orgName="Acme" />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.workspace.inviteRevoke' }));
    expect(net.gqlMutate).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'settings.workspace.inviteRevoke' }),
    );
    await waitFor(() => expect(net.gqlMutate).toHaveBeenCalledTimes(1));
    expect(net.gqlMutate.mock.calls[0]?.[1]).toEqual({ id: 'inv' });
  });
});
