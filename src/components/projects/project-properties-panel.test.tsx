import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DBProject } from '@/lib/db';
import { RootStore } from '@/stores/root-store';

const { gqlMutate, gqlQuery, holder } = vi.hoisted(() => ({
  gqlMutate: vi.fn(),
  gqlQuery: vi.fn(),
  holder: {} as { current: RootStore },
}));
vi.mock('@/hooks/use-translations', () => {
  const t = (key: string, params?: { count?: number; name?: string }) =>
    params ? `${key}:${params.name ?? params.count ?? ''}` : key;
  return { useTranslations: () => t };
});
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('@/lib/graphql', () => ({ gqlMutate, gqlQuery, isPermissionError: () => false }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/properties/assignee-select', () => ({ AssigneeSelect: () => null }));
vi.mock('@/components/properties/due-date-picker', () => ({ DueDatePicker: () => null }));
vi.mock('@/components/properties/priority-select', () => ({ PrioritySelect: () => null }));

const { ProjectPropertiesPanel } = await import('./project-properties-panel');

// jsdom does not implement <dialog>'s showModal/close.
HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
  this.open = true;
});
HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
  this.open = false;
});

const PRIVATE = { id: 'prv', name: 'Hush', private: true };
const PRIVATE_2 = { id: 'prv2', name: 'Quiet', private: true };
const PUBLIC = { id: 'pub', name: 'Alpha', private: false };
const project = { description: '', id: 'p1', name: 'Apollo', priority: 0 } as DBProject;

async function panel(teams: (typeof PUBLIC)[], hiddenTeamCount = 0) {
  gqlQuery.mockResolvedValue({ hiddenTeamCount, members: [], teams });
  await act(async () => {
    render(<ProjectPropertiesPanel project={project} />);
  });
}
const remove = (name: string) =>
  fireEvent.click(screen.getByRole('button', { name: `projects.removeTeam:${name}` }));
async function add(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'projects.addTeam' }));
  fireEvent.click(await screen.findByRole('button', { name }));
}

beforeEach(() => {
  holder.current = new RootStore();
  holder.current.teamStore.upsertMany(
    [PRIVATE, PRIVATE_2, PUBLIC].map(team => ({ ...team, createdAt: '1' })) as never,
  );
  gqlMutate.mockReset().mockResolvedValue({});
  gqlQuery.mockReset();
});

describe('changing who can see a project through its teams', () => {
  it('asks before the last private team is removed, and does nothing when cancelled', async () => {
    await panel([PRIVATE]);
    remove('Hush');
    const dialog = await screen.findByRole('dialog');
    expect(gqlMutate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText('common.cancel'));
    expect(gqlMutate).not.toHaveBeenCalled();

    remove('Hush');
    fireEvent.click(await screen.findByText('projects.publishConfirm'));
    await waitFor(() => expect(gqlMutate).toHaveBeenCalledTimes(1));
    expect(gqlMutate.mock.calls[0]?.[1]).toEqual({ projectId: 'p1', teamId: 'prv' });
  });

  it('asks before a public team joins a private-only project, unseen teams included', async () => {
    await panel([], 1);
    await add('Alpha');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(gqlMutate).not.toHaveBeenCalled();
  });

  it.each([
    ['another private team stays', () => panel([PRIVATE, PRIVATE_2]), () => remove('Hush')],
    ['a team the viewer cannot see stays', () => panel([PRIVATE], 1), () => remove('Hush')],
    ['the project is public already', () => panel([PRIVATE, PUBLIC]), () => remove('Hush')],
    ['a private team is added', () => panel([PRIVATE]), () => add('Quiet')],
    ['the project has no team', () => panel([]), () => add('Alpha')],
  ])('does not ask when %s', async (_case, open, change) => {
    await open();
    await change();
    await waitFor(() => expect(gqlMutate).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says that a team the viewer cannot see is attached, and who can see the project', async () => {
    await panel([], 1);
    expect(screen.getByText(/projects\.hiddenTeams.*projects\.visibleToTeams/)).toBeInTheDocument();
  });

  it('goes by the team as it is now, not as it was when the page loaded', async () => {
    await panel([{ ...PRIVATE, private: false }]);
    expect(screen.getByText('projects.visibleToTeams')).toBeInTheDocument();
  });
});

describe('a failed save', () => {
  it('keeps the name editor and the typed text', async () => {
    await panel([]);
    gqlMutate.mockRejectedValue(new Error('no'));
    fireEvent.click(screen.getByRole('button', { name: 'common.edit' }));
    const input = screen.getByRole('textbox', { name: 'projects.name' });
    fireEvent.change(input, { target: { value: 'Zeus' } });
    await act(async () => {
      fireEvent.submit(input.closest('form') as HTMLFormElement);
    });
    expect(screen.getByRole('textbox', { name: 'projects.name' })).toHaveValue('Zeus');
  });
});
