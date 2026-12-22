import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CommandPalette } from './command-palette';

const issues = [
  { id: 'i1', identifier: 'ENG-1', priority: 0, stateId: 's1', teamId: 't1', title: 'Fix login' },
  { id: 'i2', identifier: 'ENG-2', priority: 0, stateId: 's1', teamId: 't1', title: 'Other' },
];

const stores = {
  customViewStore: { all: [] },
  documentStore: { all: [] },
  issueStore: {
    findById: (id: string) => issues.find(i => i.id === id) ?? null,
    findByIdentifier: () => null,
    search: (q: string) => (q ? issues.filter(i => i.title.toLowerCase().includes(q)) : []),
  },
  labelStore: { all: [] },
  organizationMemberStore: { rolesByUserId: { me: 'member' } as Record<string, string> },
  projectStore: { all: [] },
  teamStore: { all: [], findById: () => ({ key: 'ENG' }) },
  uiStore: {
    closeCommandPalette: vi.fn(),
    commandPaletteOpen: true,
  },
  userStore: { all: [], currentUser: { id: 'me' } },
  workflowStateStore: { findById: () => ({ color: 'c' }), findByTeamId: () => [] },
};

vi.mock('@/providers/store-provider', () => ({ useStore: () => stores }));
vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('@/hooks/use-theme', () => ({ useTheme: () => ({ setTheme: vi.fn() }) }));
vi.mock('@/providers/accent-provider', () => ({ useAccent: () => ({ setAccent: vi.fn() }) }));
vi.mock('@/hooks/use-issue-update', () => ({ useIssueUpdate: () => vi.fn() }));
vi.mock('@/hooks/use-issue-reminders', () => ({
  useIssueReminders: () => ({
    clearReminder: vi.fn(),
    reminderFor: () => null,
    setReminder: vi.fn(),
  }),
}));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatDateTime: (d: Date) => String(d) }),
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'demo' }),
  usePathname: () => '/demo',
  useRouter: () => ({ push: vi.fn() }),
}));

Element.prototype.scrollIntoView = vi.fn();

function input() {
  return screen.getByRole('combobox') as HTMLInputElement;
}

describe('CommandPalette', () => {
  it('offers "New project" to members but not to org guests', () => {
    const { unmount } = render(<CommandPalette />);
    expect(screen.getByText('commandPalette.actions.createProject')).toBeTruthy();
    unmount();
    stores.organizationMemberStore.rolesByUserId.me = 'guest';
    try {
      render(<CommandPalette />);
      expect(screen.getByText('commandPalette.actions.createIssue')).toBeTruthy();
      expect(screen.queryByText('commandPalette.actions.createProject')).toBeNull();
    } finally {
      stores.organizationMemberStore.rolesByUserId.me = 'member';
    }
  });

  it('aria-activedescendant follows the rendered options, not the previous render', () => {
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: 'login' } });
    const id = input().getAttribute('aria-activedescendant');
    expect(id).toBeTruthy();
    expect(document.getElementById(id as string)).not.toBeNull();
    // A query with no results: the input must stop pointing at an option.
    fireEvent.change(input(), { target: { value: 'zzzz-no-match' } });
    expect(input().getAttribute('aria-activedescendant')).toBeNull();
  });

  it('restores the search after backing out of an issue sub-menu', () => {
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: 'login' } });
    act(() => {
      input().setSelectionRange(5, 5);
      fireEvent.keyDown(window, { key: 'Tab' });
    });
    expect(input().value).toBe('');
    act(() => {
      fireEvent.keyDown(window, { key: 'Escape' });
    });
    expect(input().value).toBe('login');
  });

  it('offers "Remind me…" in the issue actions and opens the reminder presets', () => {
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: 'login' } });
    act(() => {
      input().setSelectionRange(5, 5);
      fireEvent.keyDown(window, { key: 'Tab' });
    });
    const remind = screen.getByText('commandPalette.submenu.remindMe');
    act(() => {
      fireEvent.click(remind);
    });
    expect(screen.getByText(/^reminders\.tomorrow/)).toBeTruthy();
    expect(screen.getByText(/^reminders\.nextWeek/)).toBeTruthy();
  });

  it('groups sections with role=group instead of loose presentation labels', () => {
    render(<CommandPalette />);
    fireEvent.change(input(), { target: { value: 'login' } });
    const group = screen.getAllByRole('group')[0];
    expect(group.getAttribute('aria-labelledby')).toBeTruthy();
  });

  it('hands focus back to the opener on close', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();
    vi.useFakeTimers();
    const { unmount } = render(<CommandPalette />);
    act(() => vi.runAllTimers());
    vi.useRealTimers();
    expect(input()).toHaveFocus();
    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });
});

it('offers admin-only settings pages to admins alone', () => {
  const { unmount } = render(<CommandPalette />);
  expect(screen.queryByText('commandPalette.actions.goToAuditLog')).toBeNull();
  expect(screen.queryByText('commandPalette.actions.goToWebhooks')).toBeNull();
  expect(screen.getByText('commandPalette.actions.goToSettings')).toBeInTheDocument();
  unmount();
  stores.organizationMemberStore.rolesByUserId.me = 'admin';
  try {
    render(<CommandPalette />);
    expect(screen.getByText('commandPalette.actions.goToAuditLog')).toBeInTheDocument();
    expect(screen.getByText('commandPalette.actions.goToMembers')).toBeInTheDocument();
  } finally {
    stores.organizationMemberStore.rolesByUserId.me = 'member';
  }
});
