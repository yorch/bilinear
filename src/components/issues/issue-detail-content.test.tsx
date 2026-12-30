import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IssueDetailContent } from './issue-detail-content';

const offTeam = vi.hoisted(() => ({ guest: false, pending: false, value: false }));
vi.mock('@/hooks/use-org-role', () => ({ useOrgRole: () => ({ isGuest: offTeam.guest }) }));
vi.mock('@/lib/viewer-team-roles', async original => ({
  ...(await original<typeof import('@/lib/viewer-team-roles')>()),
  isOffTeam: () => offTeam.value,
  isTeamRolePending: () => offTeam.pending,
}));
vi.mock('@/components/teams/team-read-only-notice', () => ({ TeamReadOnlyNotice: () => null }));

vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({
    formatDate: (v: unknown) => String(v),
    formatDueDate: (v: string) => `fmt(${v.slice(0, 10)})`,
    intlLocale: 'en-US',
  }),
}));

vi.mock('next/navigation', () => ({ useParams: () => ({ workspace: 'demo' }) }));

const change = vi.hoisted(() => ({
  value: { remote: false, synced: true } as {
    remote: boolean;
    saveNow?: () => boolean;
    synced: boolean;
  },
}));

const emptyStore = {
  all: [],
  findById: () => null,
  findByTeamId: () => [],
  pool: new Map(),
};
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    cycleStore: emptyStore,
    issueStore: emptyStore,
    labelStore: emptyStore,
    organizationMemberStore: { rolesByUserId: {} },
    projectStore: emptyStore,
    teamStore: { findById: () => ({ issueEstimationType: 'fibonacci' }) },
    userStore: { currentUser: null, ...emptyStore },
  }),
}));

// The sections below the property rail are not under test and pull in the
// network, the editor and the transaction queue.
vi.mock('@/components/editor/tiptap-editor.lazy', () => ({
  TipTapEditor: (p: {
    content: string;
    onBlur?: () => void;
    onChange?: (html: string, change: { remote: boolean; synced: boolean }) => void;
    onTaskToggle?: (html: string) => void;
    readOnly?: boolean;
  }) =>
    p.readOnly ? (
      <input onChange={() => p.onTaskToggle?.('<p>ticked</p>')} type="checkbox" />
    ) : (
      <textarea
        aria-label="description"
        onBlur={p.onBlur}
        onChange={e => p.onChange?.(e.target.value, change.value)}
        value={p.content}
      />
    ),
}));
vi.mock('@/components/custom-fields/custom-fields-editor', () => ({
  CustomFieldsEditor: () => null,
}));
vi.mock('@/components/properties/assignee-select', () => ({ AssigneeSelect: () => null }));
vi.mock('@/components/properties/label-select', () => ({ LabelSelect: () => null }));
vi.mock('@/components/properties/milestone-select', () => ({ MilestoneSelect: () => null }));
vi.mock('@/components/properties/status-select', () => ({ StatusSelect: () => null }));
vi.mock('@/components/properties/priority-select', () => ({ PrioritySelect: () => null }));
vi.mock('./activity-timeline', () => ({ ActivityTimeline: () => null }));
vi.mock('./ai-insights', () => ({ AiInsights: () => null }));
vi.mock('./comment-thread', () => ({ CommentThread: () => null }));
vi.mock('./file-attachments', () => ({ FileAttachments: () => null }));
vi.mock('./issue-picker', () => ({ IssuePicker: () => null }));
vi.mock('./issue-reaction-bar', () => ({ IssueReactionBar: () => null }));
vi.mock('./issue-reminder-chip', () => ({ IssueReminderChip: () => null }));
vi.mock('./pull-requests-section', () => ({ PullRequestsSection: () => null }));
vi.mock('./relations-section', () => ({ RelationsSection: () => <div>relations</div> }));
vi.mock('./sub-issue-list', () => ({ SubIssueList: () => null }));

afterEach(cleanup);

const issue = {
  cycleId: null,
  description: '',
  dueDate: '2026-11-25T00:00:00.000Z',
  estimate: 3,
  id: 'i1',
  identifier: 'ENG-1',
  labels: [],
  priority: 0,
  projectId: null,
  startDate: '2026-11-20',
  stateId: 's1',
  teamId: 't1',
  title: 'Title',
} as never;

const renderContent = (layout: 'page' | 'panel') =>
  render(
    <IssueDetailContent
      issue={issue}
      labels={[]}
      layout={layout}
      onUpdate={vi.fn()}
      states={[{ id: 's1', type: 'started' } as never]}
      users={[]}
    />,
  );

const FIELDS = [
  'issueDetail.properties.project',
  'issueDetail.properties.cycle',
  'issueDetail.properties.startDate',
  'issueDetail.properties.dueDate',
  'issueDetail.properties.estimate',
];

describe('IssueDetailContent sections for a guest', () => {
  afterEach(() => Object.assign(offTeam, { guest: false, pending: false, value: false }));

  it('are not asked for until it is known that the guest is on the team', () => {
    const shown = (state: Partial<typeof offTeam>) => {
      Object.assign(offTeam, { guest: true, pending: false, value: false }, state);
      const { queryByText, unmount } = renderContent('page');
      const visible = queryByText('relations') !== null;
      unmount();
      return visible;
    };
    expect(shown({ pending: true })).toBe(false);
    expect(shown({ value: true })).toBe(false);
    expect(shown({})).toBe(true);
    expect(shown({ guest: false, pending: true })).toBe(true);
  });
});

describe('IssueDetailContent while the team role is loading', () => {
  afterEach(() => Object.assign(offTeam, { guest: false, pending: false, value: false }));

  it.each([true, false])('offers no edit it might have to take back (pending: %s)', pending => {
    Object.assign(offTeam, { pending });
    renderContent('page');
    expect(screen.queryByRole('button', { name: 'issueDetail.editDescription' }) === null).toBe(
      pending,
    );
  });
});

describe('IssueDetailContent property labels', () => {
  it('panel layout: every field name appears exactly once (the row label, no chip repeat)', () => {
    const { container } = renderContent('panel');
    for (const name of FIELDS) {
      expect(within(container).getAllByText(name), name).toHaveLength(1);
    }
  });

  it('page layout: the row label is hidden below lg and the chip carries the name instead', () => {
    const { container } = renderContent('page');
    for (const name of FIELDS) {
      const hits = within(container).getAllByText(name);
      expect(hits, name).toHaveLength(2);
      expect(
        hits.some(h => h.className.includes('max-lg:hidden')),
        name,
      ).toBe(true);
      expect(
        hits.some(h => h.className.includes('lg:hidden')),
        name,
      ).toBe(true);
    }
  });

  const day = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

  it('the due-date picker refuses a day before the start date', () => {
    renderContent('page');
    fireEvent.click(
      screen.getByRole('button', { name: /properties\.dueDate .*fmt\(2026-11-25\)/ }),
    );
    expect(day('Thursday, November 19, 2026').disabled).toBe(true);
    expect(day('Friday, November 20, 2026').disabled).toBe(false);
  });

  it('the start-date picker refuses a day after the due date', () => {
    renderContent('page');
    fireEvent.click(
      screen.getByRole('button', { name: /properties\.startDate .*fmt\(2026-11-20\)/ }),
    );
    expect(day('Wednesday, November 25, 2026').disabled).toBe(false);
    expect(day('Thursday, November 26, 2026').disabled).toBe(true);
  });
});

describe('IssueDetailContent description', () => {
  it('saves on window blur without closing the editor', () => {
    const onUpdate = vi.fn();
    render(
      <IssueDetailContent
        issue={issue}
        labels={[]}
        layout="page"
        onUpdate={onUpdate}
        states={[]}
        users={[]}
      />,
    );
    fireEvent.click(screen.getByText('issueDetail.descriptionPlaceholder'));
    fireEvent.change(screen.getByLabelText('description'), { target: { value: '<p>new</p>' } });
    fireEvent.blur(window);
    expect(onUpdate).toHaveBeenCalledWith('i1', {
      description: '<p>new</p>',
      descriptionLateBase: '',
    });
    expect(screen.getByLabelText('description')).toBeInTheDocument();
  });
});

describe('IssueDetailContent description saves', () => {
  const setup = (description = '<p>old</p>') => {
    const onUpdate = vi.fn();
    const element = (text: string, id = 'i1') => (
      <IssueDetailContent
        issue={{ ...(issue as object), description: text, id } as never}
        labels={[]}
        layout="page"
        onUpdate={onUpdate}
        states={[]}
        users={[]}
      />
    );
    const { rerender, unmount } = render(element(description));
    return {
      edit: (text: string, remote = false, synced = true, saveNow?: () => boolean) => {
        change.value = { remote, saveNow, synced };
        fireEvent.change(screen.getByLabelText('description'), { target: { value: text } });
      },
      onUpdate,
      open: () => fireEvent.click(screen.getByText('issueDetail.editDescription')),
      stored: (text: string) => rerender(element(text)),
      switchTo: (id: string) => rerender(element('<p>other</p>', id)),
      unmount,
    };
  };
  const leave = () => fireEvent.blur(screen.getByLabelText('description'));

  it('an editor that only received edits of others saves nothing', () => {
    const { edit, onUpdate, open } = setup();
    open();
    edit('<p>theirs</p>', true);
    leave();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('sends what unsynced text started from, then what was sent before', () => {
    const { edit, onUpdate, open, stored } = setup();
    open();
    edit('<p>a</p>', false, false);
    fireEvent.blur(window);
    stored('<p>a</p>');
    edit('<p>ab</p>', false, false);
    fireEvent.blur(window);
    expect(onUpdate.mock.calls.map(call => call[1])).toEqual([
      { description: '<p>a</p>', descriptionBase: '<p>old</p>' },
      { description: '<p>ab</p>', descriptionBase: '<p>a</p>' },
    ]);
  });

  it('starts again from the same text after a refused save', () => {
    const { edit, onUpdate, open, stored } = setup();
    open();
    edit('<p>a</p>', false, false);
    fireEvent.blur(window);
    stored('<p>a</p>');
    stored('<p>old</p>');
    edit('<p>ab</p>', false, false);
    fireEvent.blur(window);
    expect(onUpdate).toHaveBeenLastCalledWith('i1', {
      description: '<p>ab</p>',
      descriptionBase: '<p>old</p>',
    });
  });

  // Neither gives the editor a blur: the browser's Back button, for one.
  it.each(['unmount', 'switchTo'] as const)('saves when the issue is left by %s', how => {
    const view = setup();
    view.open();
    view.edit('<p>typed</p>', false, false);
    view[how]('i2');
    expect(view.onUpdate.mock.calls).toEqual([
      ['i1', { description: '<p>typed</p>', descriptionBase: '<p>old</p>' }],
    ]);
  });

  it('saves unsynced text once typing pauses, and leaves synced text to the server', () => {
    vi.useFakeTimers();
    try {
      const { edit, onUpdate, open } = setup();
      open();
      edit('<p>live</p>');
      vi.advanceTimersByTime(60_000);
      expect(onUpdate).not.toHaveBeenCalled();
      edit('<p>a</p>', false, false);
      vi.advanceTimersByTime(2_000);
      edit('<p>ab</p>', false, false);
      vi.advanceTimersByTime(2_000);
      expect(onUpdate).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1_000);
      expect(onUpdate.mock.calls.map(call => call[1].description)).toEqual(['<p>ab</p>']);
      vi.advanceTimersByTime(60_000);
      expect(onUpdate).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves saving to the live document, which knows what else was stored', () => {
    const { edit, onUpdate, open } = setup();
    const saveNow = vi.fn(() => true);
    open();
    edit('<p>typed</p>', false, true, saveNow);
    expect(saveNow).not.toHaveBeenCalled();
    leave();
    expect(saveNow).toHaveBeenCalledOnce();
    expect(onUpdate).not.toHaveBeenCalled();

    // Out of reach: it is ours to save.
    open();
    edit('<p>more</p>', false, true, () => false);
    leave();
    expect(onUpdate.mock.calls.map(call => call[1].description)).toEqual(['<p>more</p>']);

    // It has a save of ours to replace, which the live document does not know of.
    open();
    edit('<p>alone</p>', false, false, () => false);
    fireEvent.blur(window);
    edit('<p>together</p>', false, true, saveNow);
    leave();
    expect(onUpdate.mock.lastCall?.[1].description).toBe('<p>together</p>');
    expect(saveNow).toHaveBeenCalledOnce();
  });

  it('saves when the page is closed or reloaded', () => {
    const { edit, onUpdate, open } = setup();
    open();
    edit('<p>typed</p>');
    fireEvent(window, new Event('pagehide'));
    expect(onUpdate).toHaveBeenCalledWith('i1', {
      description: '<p>typed</p>',
      descriptionLateBase: '<p>old</p>',
    });
  });

  it('ticking a box saves it and does not open the editor', () => {
    const { onUpdate } = setup();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(onUpdate).toHaveBeenCalledWith('i1', {
      description: '<p>ticked</p>',
      descriptionBase: '<p>old</p>',
    });
    expect(screen.queryByLabelText('description')).toBeNull();
  });
});

describe('IssueDetailContent outside the team', () => {
  afterEach(() => {
    offTeam.value = false;
  });

  it('offers nothing to edit', () => {
    offTeam.value = true;
    const { container } = renderContent('panel');
    // The title and the description are what a click otherwise turns into fields.
    expect(screen.queryByRole('button', { name: 'Title' })).toBeNull();
    expect(screen.getByText('issueDetail.noDescription')).toBeInTheDocument();
    const pickers = within(screen.getByTestId('issue-properties')).getAllByRole('button');
    expect(pickers.filter(button => !button.matches(':disabled'))).toEqual([
      screen.getByRole('button', { name: 'issues.copyBranchName' }),
    ]);
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('IssueDetailContent title editing', () => {
  const view = (title: string, onUpdate: () => void) => (
    <IssueDetailContent
      issue={{ ...(issue as object), title } as never}
      labels={[]}
      layout="page"
      onUpdate={onUpdate}
      states={[{ id: 's1', type: 'started' } as never]}
      users={[]}
    />
  );
  const field = () =>
    screen.getByRole('textbox', { name: 'issueDetail.createModal.titlePlaceholder' });

  it('does not write an untouched title back over a rename that arrived meanwhile', () => {
    const onUpdate = vi.fn();
    const { rerender, unmount } = render(view('Title', onUpdate));
    fireEvent.click(screen.getByRole('button', { name: 'Title' }));
    fireEvent.focus(field());
    rerender(view('Renamed elsewhere', onUpdate));
    fireEvent.blur(field());
    unmount();
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('saves a title the user typed', () => {
    const onUpdate = vi.fn();
    render(view('Title', onUpdate));
    fireEvent.click(screen.getByRole('button', { name: 'Title' }));
    fireEvent.focus(field());
    fireEvent.change(field(), { target: { value: 'Mine' } });
    fireEvent.blur(field());
    expect(onUpdate).toHaveBeenCalledWith('i1', { title: 'Mine' });
  });
});
