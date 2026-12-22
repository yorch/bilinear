import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RootStore } from '@/stores/root-store';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
const { holder } = vi.hoisted(() => ({ holder: {} as { current: unknown } }));
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.current }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/graphql', () => ({
  gql: vi.fn(() => Promise.resolve({})),
  gqlMutate: vi.fn(),
  gqlQuery: vi.fn(() => Promise.resolve(null)),
}));
// Each section has its own data needs; this test is about the view around them.
vi.mock('@/components/analytics/project-burnup-section', () => ({
  ProjectBurnupSection: () => null,
}));
vi.mock('@/components/projects/progress-sparkline', () => ({ ProgressSparkline: () => null }));
vi.mock('@/components/projects/project-documents-section', () => ({
  ProjectDocumentsSection: () => null,
}));
vi.mock('@/components/projects/project-milestones-section', () => ({
  ProjectMilestonesSection: () => null,
}));
vi.mock('@/components/projects/project-properties-panel', () => ({
  ProjectPropertiesPanel: () => null,
}));
vi.mock('@/components/projects/project-updates-section', () => ({
  ProjectUpdatesSection: () => null,
}));
vi.mock('@/components/shared/planning-issue-parts', () => ({
  IssueStateDot: () => null,
  IssueTrailing: () => null,
}));

const { ProjectDetailView } = await import('./project-detail-view');

let store: RootStore;
const view = () => render(<ProjectDetailView projectSlugId="apollo" workspaceKey="acme" />);
const addProject = () =>
  store.projectStore.applySyncAction('I', 'p1', {
    color: '#000000',
    id: 'p1',
    name: 'Apollo',
    slugId: 'apollo',
    statusType: 'planned',
  } as never);

describe('ProjectDetailView', () => {
  beforeEach(() => {
    store = new RootStore();
    holder.current = store;
  });
  afterEach(cleanup);

  it('does not claim "not found" while bootstrapping or after a failed bootstrap', () => {
    store.syncStore.setStatus('bootstrapping');
    view();
    expect(screen.queryByText('projects.projectNotFound')).toBeNull();
    act(() => store.syncStore.setStatus('error'));
    expect(screen.getByText('projects.failedToLoad')).toBeInTheDocument();
    expect(screen.queryByText('projects.projectNotFound')).toBeNull();
  });

  it('follows an in-place issue update, which leaves the pool size unchanged', () => {
    addProject();
    const issue = { id: 'i1', identifier: 'ENG-1', projectId: 'p1', stateId: 's', teamId: 't' };
    store.issueStore.upsertMany([{ ...issue, title: 'Before' }] as never);
    view();
    expect(screen.getByText('Before')).toBeInTheDocument();
    act(() => store.issueStore.optimisticUpdate('i1', { title: 'After' }));
    expect(screen.getByText('After')).toBeInTheDocument();
  });

  it('hides the archive/delete menu and disables status and health for an org guest', () => {
    addProject();
    store.userStore.applySyncAction('I', 'u1', { id: 'u1' } as never);
    store.userStore.setCurrentUserId('u1');
    store.organizationMemberStore.upsertMany([{ id: 'm1', role: 'guest', userId: 'u1' }] as never);
    view();
    expect(screen.queryByTitle('projects.moreActions')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'properties.updateForm.health.onTrack' }),
    ).toBeDisabled();
  });
});
