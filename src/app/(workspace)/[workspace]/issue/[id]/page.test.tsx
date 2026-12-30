import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GqlError } from '@/lib/graphql';
import { RootStore } from '@/stores/root-store';
import IssueDetailPage from './page';

const route = vi.hoisted(() => ({ id: '', query: '' }));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useParams: () => ({ id: route.id, workspace: 'acme' }),
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(route.query),
}));
const holder = vi.hoisted(() => ({}) as { store: RootStore });
vi.mock('@/providers/store-provider', () => ({ useStore: () => holder.store }));
vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/components/issues/issue-detail-content', () => ({
  IssueDetailContent: ({ issue }: { issue: { title: string } }) => <p>{issue.title}</p>,
}));
vi.mock('@/components/issues/issue-detail-panel', () => ({
  SubscribeButton: () => null,
  useIssueSubscription: () => ({ subscribed: null, toggle: () => {} }),
}));
vi.mock('@/components/issues/issue-actions-menu', () => ({ IssueActionsMenu: () => null }));
const gqlMutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/graphql')>()),
  gqlMutate,
}));

const ID = '5b0c0a52-6f0c-4c43-9c3b-0a5f1f0e7a11';
const row = {
  createdAt: '2026-01-01',
  id: ID,
  identifier: 'OPS-2',
  number: 2,
  organizationId: 'org',
  priority: 0,
  prioritySortOrder: 0,
  sortOrder: 0,
  stateId: 'st',
  teamId: 'ops',
  title: 'Fix the login page',
  trashed: false,
  updatedAt: '2026-01-01',
};

async function open(id: string) {
  route.id = id;
  render(<IssueDetailPage />);
  await act(async () => {});
}

beforeEach(() => {
  holder.store = new RootStore();
  gqlMutate.mockReset();
  push.mockReset();
  route.query = '';
});

describe('/issue/[id]', () => {
  it.each([ID, 'OPS-2', 'ops-2', 'ENG-7'])('opens %s from the store', async id => {
    holder.store.issueStore.upsertMany([{ ...row, labelIds: [], previousIdentifiers: ['ENG-7'] }]);
    await open(id);
    expect(screen.getByText(row.title)).toBeTruthy();
    expect(gqlMutate).not.toHaveBeenCalled();
  });

  // The server answers an old identifier with the issue under its new one, and
  // the response does not carry the old one.
  it.each([ID, 'OPS-2', 'ops-2', 'ENG-7'])('opens %s when the store is still empty', async id => {
    gqlMutate.mockResolvedValue({
      issue: { ...row, labels: [], team: { id: 'ops', key: 'OPS', members: [], states: [] } },
      labels: { nodes: [] },
    });
    await open(id);
    expect(gqlMutate).toHaveBeenCalledWith(expect.any(String), { id });
    expect(screen.getByText(row.title)).toBeTruthy();
    // Stored under its own id, not under what the link said.
    expect([...holder.store.issueStore.pool.keys()]).toEqual([ID]);
  });

  it.each([
    ['/acme/my-issues', '/acme/my-issues'],
    ['/acme/..//evil.example', '/acme'],
  ])('goes back to %s as %s', async (from, to) => {
    holder.store.issueStore.upsertMany([{ ...row, labelIds: [] }]);
    route.query = new URLSearchParams({ from, fromLabel: 'Back' }).toString();
    await open(ID);
    act(() => screen.getAllByRole('button')[0]?.click());
    expect(push).toHaveBeenCalledWith(to);
  });

  it('still says so when there is no such issue', async () => {
    gqlMutate.mockResolvedValue({ issue: null });
    await open('OPS-99');
    expect(screen.getByTestId('workspace-not-found')).toBeTruthy();
  });

  it('treats an issue a guest is refused as missing, once the first sync is in', async () => {
    gqlMutate.mockRejectedValue(new GqlError('Not a member of this team', 'FORBIDDEN'));
    holder.store.syncStore.setStatus('bootstrapping');
    await open(ID);
    expect(screen.queryByTestId('workspace-not-found')).toBeNull();
    act(() => holder.store.syncStore.setStatus('connected'));
    expect(screen.getByTestId('workspace-not-found')).toBeTruthy();
    expect(screen.queryByText('Not a member of this team')).toBeNull();
  });
});
