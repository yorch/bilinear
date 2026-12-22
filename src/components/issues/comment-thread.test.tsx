import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { beginClientSession } from '@/lib/client-session';
import { clearCommentDrafts } from '@/lib/comment-drafts';
import { announceDiscussionChange } from '@/lib/discussion-events';
import { CommentThread } from './comment-thread';

vi.mock('@/hooks/use-translations', () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatRelativeTime: () => 'now' }),
}));
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'demo' }),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({ teamStore: {}, workflowStateStore: {} }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
const net = vi.hoisted(() => ({ gqlMutate: vi.fn(), gqlQuery: vi.fn() }));
vi.mock('@/lib/graphql', () => ({ ...net, isPermissionError: () => false }));

const person = { avatarBackgroundColor: 'c', displayName: 'Ann', id: 'me', initials: 'A' };
const comment = (id: string, body: string) => ({
  author: person,
  body: `<p>${body}</p>`,
  createdAt: '',
  id,
  issueId: 'i1',
  reactions: [] as Array<{ emoji: string; id: string; userId: string }>,
  replies: [],
});

const mount = async (issueId = 'i1') => {
  const view = render(<CommentThread currentUserId="me" issueId={issueId} teamId="t1" />);
  await composer();
  return view;
};
const composer = () =>
  // The editor is loaded on demand, the first time from disk.
  screen.findByRole('textbox', { name: 'issueDetail.comments.commentButton' }, { timeout: 10_000 });
const write = async (text: string) => {
  const el = (await composer()) as HTMLElement & {
    editor: { commands: { setContent: (html: string) => void } };
  };
  act(() => el.editor.commands.setContent(`<p>${text}</p>`));
  return el;
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  beginClientSession({ orgId: 'o1', userId: 'me' });
  net.gqlQuery.mockResolvedValue([comment('c1', 'first')]);
  net.gqlMutate.mockResolvedValue({});
  Range.prototype.getClientRects = () => [new DOMRect()] as never;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});

vi.setConfig({ testTimeout: 15_000 });

describe('live updates', () => {
  it("shows somebody else's comment, and drops a deleted one, without a skeleton", async () => {
    await mount();
    net.gqlQuery.mockResolvedValue([comment('c1', 'first'), comment('c2', 'second')]);
    act(() => announceDiscussionChange({ issueId: 'i1', model: 'Comment', modelId: 'c2' }));
    expect(await screen.findByText('second')).toBeInTheDocument();

    net.gqlQuery.mockResolvedValue([comment('c2', 'second')]);
    // A deletion names only the row.
    act(() => announceDiscussionChange({ model: 'Comment', modelId: 'c1' }));
    await waitFor(() => expect(screen.queryByText('first')).toBeNull());
  });

  it('ignores other issues', async () => {
    await mount();
    act(() => announceDiscussionChange({ issueId: 'i2', model: 'Comment', modelId: 'c9' }));
    act(() => announceDiscussionChange({ model: 'Comment', modelId: 'c9' }));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(net.gqlQuery).toHaveBeenCalledTimes(1);
  });
});

describe('posting', () => {
  it('Ctrl+Enter posts once, however often it is pressed', async () => {
    let done = (_: unknown) => {};
    net.gqlMutate.mockReturnValue(
      new Promise(resolve => {
        done = resolve;
      }),
    );
    await mount();
    const el = await write('hello');
    const press = () =>
      el.dispatchEvent(
        new KeyboardEvent('keydown', { bubbles: true, ctrlKey: true, key: 'Enter' }),
      );
    // The second one before React has rendered the first.
    act(() => {
      press();
      press();
    });
    expect(net.gqlMutate).toHaveBeenCalledTimes(1);
    expect(net.gqlMutate.mock.calls[0][1].input.body).toBe('<p>hello</p>');
    await act(async () => done({}));
    await waitFor(async () => expect(await composer()).toHaveTextContent(/^$/));
  });

  it('keeps what was typed while the comment was on its way', async () => {
    let done = (_: unknown) => {};
    net.gqlMutate.mockReturnValue(
      new Promise(resolve => {
        done = resolve;
      }),
    );
    await mount();
    fireEvent.keyDown(await write('hello'), { ctrlKey: true, key: 'Enter' });
    await write('hello, and one more thing');
    await act(async () => done({}));
    expect(await composer()).toHaveTextContent('hello, and one more thing');
  });

  it('a quote reply takes the focus', async () => {
    await mount();
    fireEvent.click(screen.getByRole('button', { name: 'issueDetail.comments.quoteReply' }));
    const reply = await screen.findByRole('textbox', { name: 'issueDetail.comments.replyLabel' });
    await waitFor(() => expect(reply).toHaveFocus());
  });
});

describe('drafts', () => {
  it('survive closing, stay with their issue, and go when posted', async () => {
    const first = await mount();
    await write('unfinished');
    first.unmount();

    const other = await mount('i2');
    expect(await composer()).toHaveTextContent(/^$/);
    other.unmount();

    await mount();
    const el = await composer();
    expect(el).toHaveTextContent('unfinished');
    fireEvent.keyDown(el, { ctrlKey: true, key: 'Enter' });
    await waitFor(() => expect(Object.keys(localStorage)).toEqual([]));
  });

  it('are kept, with a plain explanation, when posting offline', async () => {
    net.gqlMutate.mockRejectedValue(new TypeError('Failed to fetch'));
    await mount();
    fireEvent.keyDown(await write('offline'), { ctrlKey: true, key: 'Enter' });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('issueDetail.comments.postOffline'),
    );
    expect(await composer()).toHaveTextContent('offline');
  });

  it('are forgotten when the session ends', async () => {
    await mount();
    await write('secret');
    expect(Object.values(localStorage)).toEqual(['<p>secret</p>']);
    clearCommentDrafts();
    expect(Object.keys(localStorage)).toEqual([]);
  });
});
