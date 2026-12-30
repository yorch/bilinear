import { act, fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';
import TeamSettingsPage from './page';

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-document-title', () => ({ useDocumentTitle: () => {} }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ key: 'ENG', workspace: 'acme' }),
  useRouter: () => ({ push }),
}));
const { push, storeHolder } = vi.hoisted(() => ({
  push: vi.fn(),
  storeHolder: {} as { current: RootStore },
}));

HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});
vi.mock('@/providers/store-provider', () => ({ useStore: () => storeHolder.current }));
vi.mock('@/lib/graphql', () => ({
  gql: vi.fn().mockResolvedValue({ data: {} }),
  gqlMutate: vi.fn().mockResolvedValue({}),
  gqlQuery: vi.fn().mockResolvedValue(null),
  isPermissionError: () => false,
}));

async function renderWith(status: string) {
  runInAction(() => {
    storeHolder.current.syncStore.status = status as never;
  });
  await act(async () => {
    render(<TeamSettingsPage />);
  });
}

beforeEach(() => {
  storeHolder.current = new RootStore();
});

describe('team settings with an empty team pool', () => {
  it.each(['idle', 'bootstrapping'])(
    'shows a skeleton, not "not found", while %s',
    async status => {
      await renderWith(status);
      expect(screen.queryByText('settings.team.notFound')).toBeNull();
      expect(screen.getByRole('status')).toBeInTheDocument();
    },
  );

  it('offers a retry when the bootstrap failed', async () => {
    await renderWith('error');
    expect(screen.queryByText('settings.team.notFound')).toBeNull();
    expect(screen.getByText('common.somethingWentWrong')).toBeInTheDocument();
  });

  it('says not found once the data is in', async () => {
    await renderWith('connected');
    expect(screen.getByText('settings.team.notFound')).toBeInTheDocument();
  });
});

describe('team settings with a team', () => {
  async function renderTeam(role: string) {
    runInAction(() => {
      const store = storeHolder.current;
      store.userStore.pool.set('me', { displayName: 'Me', id: 'me' } as never);
      store.userStore.setCurrentUserId('me');
      store.organizationMemberStore.applySyncAction('I', 'om', {
        id: 'om',
        role,
        userId: 'me',
      } as never);
      store.teamStore.applySyncAction('I', 't1', {
        cyclesEnabled: false,
        id: 't1',
        key: 'ENG',
        name: 'Engineering',
        triageEnabled: false,
      } as never);
    });
    await renderWith('connected');
  }
  const nameField = () => screen.getByLabelText('settings.team.teamName');
  const back = () => screen.getByRole('link', { name: 'settings.team.back' });

  it('holds a click on a link while changes are unsaved', async () => {
    await renderTeam('admin');
    fireEvent.change(nameField(), { target: { value: 'Platform' } });

    // A section link stays on the page, so it is not in the way.
    fireEvent.click(screen.getByRole('link', { name: 'settings.team.members' }));
    expect(screen.queryByText('settings.team.leaveUnsavedMessage')).toBeNull();

    expect(fireEvent.click(back())).toBe(false);
    expect(screen.getByText('settings.team.leaveUnsavedMessage')).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'settings.team.leaveUnsavedConfirm' }));
    expect(push.mock.lastCall?.[0]).toBe('/acme/team/ENG');
  });

  it('keeps unsaved edits when the team changes remotely, and takes the rest', async () => {
    await renderTeam('admin');
    const description = () => screen.getByLabelText('settings.team.description');
    fireEvent.change(nameField(), { target: { value: 'Platform' } });
    await act(async () => {
      const { teamStore } = storeHolder.current;
      teamStore.applySyncAction('U', 't1', {
        ...teamStore.findById('t1'),
        description: 'Changed elsewhere',
        name: 'Renamed elsewhere',
      } as never);
    });
    expect(nameField()).toHaveValue('Platform');
    expect(description()).toHaveValue('Changed elsewhere');
  });

  it('is read-only for a workspace guest', async () => {
    await renderTeam('guest');
    expect(nameField()).toBeDisabled();
    expect(screen.getByText('settings.team.readOnlyNotice')).toBeInTheDocument();
  });
});
