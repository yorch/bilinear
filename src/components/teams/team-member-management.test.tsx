import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TeamMemberManagement } from './team-member-management';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));

HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

const member = (id: string, isOwner: boolean) => ({
  avatarBackgroundColor: 'gray',
  displayName: id,
  email: `${id}@x.com`,
  initials: id,
  isOwner,
  membershipId: `m-${id}`,
  userId: id,
});

describe('removing a member', () => {
  afterEach(cleanup);

  it('asks in a dialog before removing', () => {
    const onRemoveMember = vi.fn().mockResolvedValue(undefined);
    render(
      <TeamMemberManagement
        currentUserId="me"
        members={[member('me', true), member('bo', false)]}
        onAddMember={vi.fn()}
        onRemoveMember={onRemoveMember}
        onToggleOwner={vi.fn()}
        orgUsers={[]}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'teams.removeMember' }));
    expect(onRemoveMember).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'teams.removeMember' }));
    expect(onRemoveMember).toHaveBeenCalledWith('m-bo');
  });
});
