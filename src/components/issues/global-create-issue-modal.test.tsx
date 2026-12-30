import { act, fireEvent, render, screen } from '@testing-library/react';
import { runInAction } from 'mobx';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearViewerTeamRoles, loadViewerTeamRoles } from '@/lib/viewer-team-roles';
import { RootStore } from '@/stores/root-store';
import { GlobalCreateIssueModal } from './global-create-issue-modal';

// jsdom does not implement <dialog>'s showModal/close. ModalDialog calls
// showModal() in an effect, so without a stub the render throws before the
// test can assert anything. Set the `open` attribute so jest-dom's
// toBeVisible() treats the dialog content as visible.
HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.removeAttribute('open');
});

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));

const { storeHolder } = vi.hoisted(() => ({ storeHolder: {} as { current: RootStore } }));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => storeHolder.current,
}));

const route = vi.hoisted(() => ({ params: {} as { key?: string }, pathname: '/' }));
vi.mock('next/navigation', () => ({
  useParams: () => route.params,
  usePathname: () => route.pathname,
}));

const createSpy = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-issue-create', () => ({
  useIssueCreate: () => createSpy,
}));
const gqlQuery = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gql: () => new Promise(() => {}), gqlQuery }));
const editor = vi.hoisted(() => ({ props: {} as { mentionUsers?: unknown } }));
vi.mock('@/components/editor/tiptap-editor.lazy', () => ({
  TipTapEditor: (props: { mentionUsers?: unknown }) => {
    editor.props = props;
    return null;
  },
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatDate: String, intlLocale: 'en-US' }),
}));

function signInAs(role: string) {
  runInAction(() => {
    storeHolder.current.userStore.upsertMany([{ id: 'me' } as never]);
    storeHolder.current.userStore.setCurrentUserId('me');
    storeHolder.current.organizationMemberStore.pool.set('m1', {
      id: 'm1',
      role,
      userId: 'me',
    } as never);
  });
}

beforeEach(async () => {
  storeHolder.current = new RootStore();
  route.params = {};
  route.pathname = '/';
  createSpy.mockReset();
  // The lookup has ended and covers no team, which counts as "may write".
  gqlQuery
    .mockReset()
    .mockReturnValue(new Promise(() => {}))
    .mockResolvedValueOnce([]);
  clearViewerTeamRoles();
  await loadViewerTeamRoles([]);
  runInAction(() => {
    storeHolder.current.teamStore.pool.clear();
    storeHolder.current.uiStore.closeCreateIssueModal();
    storeHolder.current.uiStore.closeCreateTeamModal();
  });
  signInAs('admin');
});

describe('GlobalCreateIssueModal no-teams dialog', () => {
  const signInAs = (role: string) =>
    runInAction(() => {
      const { organizationMemberStore, userStore } = storeHolder.current;
      userStore.upsertMany([{ displayName: 'Me', id: 'me' } as never]);
      userStore.setCurrentUserId('me');
      organizationMemberStore.upsertMany([{ id: 'm', role, userId: 'me' } as never]);
    });
  beforeEach(() => signInAs('admin'));

  it('sends a member to an admin instead of offering a create button that would fail', () => {
    signInAs('member');
    runInAction(() => {
      storeHolder.current.uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.getByText('layout.workspacePage.askAdmin')).toBeVisible();
    expect(screen.queryByText('teams.newTeam')).toBeNull();
  });

  it('renders no-teams dialog when createIssueModalOpen and no teams exist', () => {
    runInAction(() => {
      storeHolder.current.uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.getByText('issueDetail.createModal.noTeamsTitle')).toBeVisible();
    expect(screen.getByText('issueDetail.createModal.noTeamsDescription')).toBeVisible();
    expect(screen.getByText('teams.newTeam')).toBeVisible();
    expect(screen.getByText('common.cancel')).toBeVisible();
  });

  it('Create team button closes issue modal and opens team modal', () => {
    runInAction(() => {
      storeHolder.current.uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    fireEvent.click(screen.getByText('teams.newTeam'));
    expect(storeHolder.current.uiStore.createIssueModalOpen).toBe(false);
    expect(storeHolder.current.uiStore.createTeamModalOpen).toBe(true);
  });

  it('Cancel button closes issue modal without opening team modal', () => {
    runInAction(() => {
      storeHolder.current.uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    fireEvent.click(screen.getByText('common.cancel'));
    expect(storeHolder.current.uiStore.createIssueModalOpen).toBe(false);
    expect(storeHolder.current.uiStore.createTeamModalOpen).toBe(false);
  });

  it('offers no team creation to someone who cannot create one', () => {
    signInAs('member');
    runInAction(() => {
      storeHolder.current.uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.getByText('layout.workspacePage.askAdmin')).toBeVisible();
    expect(screen.queryByText('teams.newTeam')).toBeNull();
  });

  it('returns null when modal is closed', () => {
    render(<GlobalCreateIssueModal />);
    expect(screen.queryByText('issueDetail.createModal.noTeamsTitle')).toBeNull();
  });
});

describe('GlobalCreateIssueModal defaults', () => {
  const state = (id: string, teamId: string, type: string, position: number) =>
    ({ color: 'c', id, name: id, position, teamId, type }) as never;

  beforeEach(() => {
    const { cycleStore, labelStore, teamStore, uiStore, workflowStateStore } = storeHolder.current;
    runInAction(() => {
      teamStore.upsertMany([
        {
          createdAt: '1',
          defaultIssueStateId: 'eng-todo',
          id: 'eng',
          issueEstimationType: 'fibonacci',
          key: 'ENG',
          name: 'Eng',
          triageEnabled: true,
        } as never,
        {
          createdAt: '2',
          id: 'ops',
          issueEstimationType: 'fibonacci',
          key: 'OPS',
          name: 'Ops',
        } as never,
      ]);
      workflowStateStore.upsertMany([
        state('eng-triage', 'eng', 'triage', 0),
        state('eng-backlog', 'eng', 'backlog', 1),
        state('eng-todo', 'eng', 'unstarted', 2),
        state('ops-backlog', 'ops', 'backlog', 1),
      ]);
      labelStore.upsertMany([
        { color: 'c', id: 'global', name: 'Global', teamId: null } as never,
        { color: 'c', id: 'eng-only', name: 'EngOnly', teamId: 'eng' } as never,
      ]);
      cycleStore.upsertMany([
        {
          endsAt: '2020-01-02',
          id: 'eng-cycle',
          name: 'Eng sprint',
          number: 1,
          startsAt: '2020-01-01',
          teamId: 'eng',
        } as never,
      ]);
      uiStore.createIssueModalOpen = true;
    });
  });

  it('offers people to mention in the description', () => {
    runInAction(() =>
      storeHolder.current.userStore.upsertMany([{ displayName: 'Ana', id: 'ana' } as never]),
    );
    render(<GlobalCreateIssueModal />);
    expect(editor.props.mentionUsers).toContainEqual({ id: 'ana', label: 'Ana' });
  });

  const submit = async () => {
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'New' } });
    await act(async () => {
      fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    });
    return createSpy.mock.calls[0]?.[0];
  };

  it("preselects the team's configured default status, not backlog and not triage", async () => {
    render(<GlobalCreateIssueModal />);
    expect(await submit()).toMatchObject({ stateId: 'eng-todo' });
  });

  const loadRoles = (memberships: Array<{ role: string; teamId: string }>) => {
    gqlQuery.mockResolvedValueOnce(memberships);
    return loadViewerTeamRoles(['eng', 'ops']);
  };

  it('shows neither the form nor "no teams" until the roles are known', async () => {
    clearViewerTeamRoles();
    const { container } = render(<GlobalCreateIssueModal />);
    expect(container).toBeEmptyDOMElement();
    await act(() =>
      loadRoles([
        { role: 'member', teamId: 'eng' },
        { role: 'member', teamId: 'ops' },
      ]),
    );
    expect(await submit()).toMatchObject({ stateId: 'eng-todo' });
  });

  it('offers only teams the viewer may create issues in', async () => {
    // On ENG's page, but a guest there: the dialog has to fall back to OPS.
    route.params = { key: 'ENG' };
    await loadRoles([
      { role: 'guest', teamId: 'eng' },
      { role: 'member', teamId: 'ops' },
    ]);
    render(<GlobalCreateIssueModal />);
    // Not silently: it says the issue is going somewhere else.
    expect(screen.getByRole('note')).toHaveTextContent('issueDetail.createModal.notInTeam');
    expect(await submit()).toMatchObject({ stateId: 'ops-backlog' });
    expect(screen.queryByText('Eng')).toBeNull();
  });

  it('reopens a refused issue as it was, on its own team and without the default template', async () => {
    route.params = { key: 'ENG' };
    runInAction(() => {
      storeHolder.current.issueTemplateStore.pool.set('t', {
        id: 't',
        isDefault: true,
        name: 'Bug',
        teamId: 'ops',
        templateData: { priority: 1, title: 'From template' },
      } as never);
      storeHolder.current.uiStore.openCreateIssueModal({
        assigneeId: 'left-the-workspace',
        cycleId: 'deleted-cycle',
        labelIds: ['global', 'deleted-label'],
        parentId: 'never-saved',
        priority: 3,
        projectId: 'deleted-project',
        stateId: 'deleted-status',
        teamId: 'ops',
        title: 'Typed by hand',
      });
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByDisplayValue('Typed by hand')).toBeVisible();
    fireEvent.click(screen.getByText('issueDetail.createModal.createIssue'));
    await act(async () => {});
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        assigneeId: undefined,
        cycleId: undefined,
        labelIds: ['global'],
        parentId: undefined,
        priority: 3,
        projectId: undefined,
        stateId: 'ops-backlog',
        title: 'Typed by hand',
      }),
    );
  });

  it('starts from the default template of the team, read from the store', async () => {
    route.params = { key: 'ENG' };
    runInAction(() => {
      storeHolder.current.issueTemplateStore.pool.set('t', {
        id: 't',
        isDefault: true,
        name: 'Bug',
        teamId: 'eng',
        templateData: { title: 'From template' },
      } as never);
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.getByDisplayValue('From template')).toBeVisible();
    expect(screen.getByText('issueDetail.templates.applyTemplate')).toBeVisible();
  });

  it('explains itself when the viewer cannot create issues in any team', async () => {
    // The other team is private, so there is none to join either.
    runInAction(() => {
      const { teamStore } = storeHolder.current;
      teamStore.upsertMany(teamStore.all.map(team => ({ ...team, private: true })));
    });
    await loadRoles([{ role: 'guest', teamId: 'eng' }]);
    render(<GlobalCreateIssueModal />);
    expect(screen.getByText('issueDetail.createModal.noWritableTeamsDescription')).toBeVisible();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('still creates into triage from the triage page', async () => {
    route.params = { key: 'ENG' };
    route.pathname = '/acme/team/ENG/triage';
    render(<GlobalCreateIssueModal />);
    expect(await submit()).toMatchObject({ stateId: 'eng-triage' });
  });

  it('drops the picks that belong to the old team when the team changes', async () => {
    render(<GlobalCreateIssueModal />);
    const pick = (trigger: string, option: string) => {
      fireEvent.click(screen.getByTitle(trigger));
      fireEvent.click(screen.getByText(option));
    };
    pick('properties.cycle.setCycle', 'Eng sprint');
    fireEvent.click(screen.getByTitle('properties.label.noLabels'));
    fireEvent.click(screen.getByText('Global'));
    fireEvent.click(screen.getAllByText('EngOnly')[0] as HTMLElement);
    pick('issueDetail.createModal.team', 'Ops');
    expect(await submit()).toMatchObject({
      cycleId: undefined,
      estimate: undefined,
      labelIds: ['global'],
      stateId: 'ops-backlog',
    });
  });
});

describe('GlobalCreateIssueModal template shortcut', () => {
  it('opens the templates on Option+C, which types another character on macOS', () => {
    const { issueTemplateStore, teamStore, uiStore, workflowStateStore } = storeHolder.current;
    runInAction(() => {
      teamStore.upsertMany([{ createdAt: '1', id: 'eng', key: 'ENG', name: 'Eng' } as never]);
      workflowStateStore.upsertMany([
        { color: 'c', id: 's', name: 's', position: 0, teamId: 'eng', type: 'backlog' } as never,
      ]);
      issueTemplateStore.upsertMany([
        { id: 'tpl', name: 'Bug report', teamId: 'eng', templateData: {} } as never,
      ]);
      uiStore.createIssueModalOpen = true;
    });
    render(<GlobalCreateIssueModal />);
    expect(screen.queryByText('issueDetail.templates.title')).toBeNull();
    fireEvent.keyDown(window, { altKey: true, code: 'KeyC', key: 'ç' });
    expect(screen.getByText('issueDetail.templates.title')).toBeInTheDocument();
  });
});
