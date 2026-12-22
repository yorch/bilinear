import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ intlLocale: 'en-US' }) }));
const { holder, gql } = vi.hoisted(() => ({
  gql: vi.fn(() => Promise.resolve({ data: {} })),
  holder: {} as { current: unknown },
}));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('@/lib/graphql', () => ({ gql }));

const { ProjectMilestonesSection } = await import('./project-milestones-section');

function setup() {
  const store = new RootStore();
  holder.current = store;
  // The store holds what sync delivers: a full ISO timestamp, not a date.
  store.projectStore.applyMilestoneSyncAction('I', 'm1', {
    description: 'Old notes',
    id: 'm1',
    name: 'Beta',
    projectId: 'p1',
    sortOrder: 0,
    targetDate: '2026-10-01T00:00:00.000Z',
  } as never);
  render(<ProjectMilestonesSection projectId="p1" />);
  fireEvent.click(screen.getByTitle('projects.editMilestone'));
}

const sentInput = () =>
  (gql.mock.calls.at(-1) as unknown as [string, { input: Record<string, unknown> }])[1].input;

describe('ProjectMilestonesSection edit', () => {
  afterEach(() => {
    cleanup();
    gql.mockClear();
  });

  it('round-trips a stored timestamp as YYYY-MM-DD', async () => {
    setup();
    expect(screen.getByLabelText('projects.targetDate')).toHaveValue('2026-10-01');
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(gql).toHaveBeenCalled());
    expect(sentInput().targetDate).toBe('2026-10-01');
  });

  it('sends null to clear the description and date', async () => {
    setup();
    fireEvent.change(screen.getByLabelText('projects.description'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('projects.targetDate'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }));
    await waitFor(() => expect(gql).toHaveBeenCalled());
    expect(sentInput()).toMatchObject({ description: null, targetDate: null });
  });
});
