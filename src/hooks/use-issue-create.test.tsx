import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IssueStore } from '@/stores/issue-store';
import { UIStore } from '@/stores/ui-store';

const enqueueMock = vi.fn();
const pushMock = vi.fn();
const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock('@/lib/transaction-queue', () => ({
  TransactionQueue: vi.fn().mockImplementation(function TransactionQueueMock() {
    return { enqueue: enqueueMock };
  }),
}));
vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: Record<string, string>) =>
    params
      ? [
          key,
          ...Object.keys(params)
            .sort()
            .map(name => params[name]),
        ].join(':')
      : key,
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: toastErrorMock, success: toastSuccessMock },
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'demo' }),
  useRouter: () => ({ push: pushMock }),
}));
const stores = vi.hoisted(() => ({}) as { issueStore: IssueStore; uiStore: UIStore });
vi.mock('@/providers/store-provider', () => ({ useStore: () => stores }));

const { useIssueCreate } = await import('./use-issue-create');

const TEAM = { id: 'team_1', key: 'ENG', organizationId: 'org_1' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  stores.issueStore = new IssueStore();
  stores.uiStore = new UIStore();
});

describe('useIssueCreate', () => {
  it('toasts "<identifier> created" with an Open action once the server numbers the issue', async () => {
    const { result } = renderHook(() => useIssueCreate(TEAM, []));
    await act(async () => {
      await result.current({ labelIds: [], priority: 0, title: 'x' });
    });
    const callbacks = enqueueMock.mock.calls[0]?.[2];
    act(() => {
      callbacks.onSuccess({ issueCreate: { issue: { id: 'iss_9', identifier: 'ENG-12' } } });
    });
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
    const [message, action] = toastSuccessMock.mock.calls[0] ?? [];
    expect(message).toContain('ENG-12');
    action.onClick();
    expect(pushMock).toHaveBeenCalledWith('/demo/issue/iss_9');
  });

  it('stamps each create with its own client id so a replayed send is idempotent server-side', async () => {
    const { result } = renderHook(() => useIssueCreate(TEAM, []));
    await act(async () => {
      await result.current({ labelIds: [], priority: 0, title: 'a' });
      await result.current({ labelIds: [], priority: 0, title: 'b' });
    });
    const ids = enqueueMock.mock.calls.map(c => c[1].input.id);
    expect(ids[0]).toEqual(expect.any(String));
    expect(ids[1]).toEqual(expect.any(String));
    expect(ids[1]).not.toBe(ids[0]);
  });

  it('shows the row under the id it is created with, and fills it in place when answered', async () => {
    const { result } = renderHook(() => useIssueCreate(TEAM, []));
    await act(async () => {
      await result.current({ labelIds: [], priority: 0, title: 'x' });
    });
    const [, variables, callbacks] = enqueueMock.mock.calls[0] ?? [];
    expect([...stores.issueStore.pool.keys()]).toEqual([variables.input.id]);

    const row = stores.issueStore.findById(variables.input.id);
    act(() => callbacks.onSuccess({ issueCreate: { issue: { ...row, identifier: 'ENG-12' } } }));
    expect(stores.issueStore.all.map(i => i.identifier)).toEqual(['ENG-12']);
  });

  it('offers a refused issue back with everything that was entered', async () => {
    const { result } = renderHook(() => useIssueCreate(TEAM, []));
    await act(async () => {
      await result.current({
        description: '<p>Long</p>',
        labelIds: ['l'],
        priority: 2,
        title: 'x',
      });
    });
    const [, variables, callbacks] = enqueueMock.mock.calls[0] ?? [];
    // The queue folds later edits into the input it hands back.
    act(() =>
      callbacks.onError(new Error('boom'), { input: { ...variables.input, stateId: 'doing' } }),
    );
    expect(stores.issueStore.pool.size).toBe(0);
    expect(stores.issueStore.findByTeamId('team_1')).toEqual([]);

    const [message, action] = toastErrorMock.mock.calls[0] ?? [];
    expect(message).toBe('issues.createFailedNamed:boom:x');
    act(() => action.onClick());
    expect(stores.uiStore.createIssueModalOpen).toBe(true);
    expect(stores.uiStore.createIssueDraft).toMatchObject({
      description: '<p>Long</p>',
      labelIds: ['l'],
      priority: 2,
      stateId: 'doing',
      teamId: 'team_1',
      title: 'x',
    });
  });
});
