import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CommentCard, type CommentItem } from './comment-card';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-formatters', () => ({
  useFormatters: () => ({ formatRelativeTime: () => 'now' }),
}));
const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useParams: () => ({ workspace: 'demo' }),
  useRouter: () => ({ push }),
}));
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast }));
const gqlMutate = vi.hoisted(() => vi.fn());
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    teamStore: { findById: () => ({ defaultIssueStateId: 's2' }) },
    workflowStateStore: {
      findByTeamId: () => [
        { id: 's1', type: 'triage' },
        { id: 's2', type: 'unstarted' },
      ],
    },
  }),
}));
vi.mock('@/lib/graphql', () => ({ gqlMutate }));
vi.mock('@/components/editor/tiptap-editor.lazy', () => ({
  TipTapEditor: ({
    content,
    mentionUsers,
    onChange,
    readOnly,
  }: {
    content: string;
    mentionUsers?: unknown[];
    onChange?: (v: string) => void;
    readOnly?: boolean;
  }) =>
    readOnly ? (
      <div data-testid="body">{content}</div>
    ) : (
      <textarea
        data-mentions={mentionUsers?.length}
        onChange={e => onChange?.(e.target.value)}
        value={content}
      />
    ),
}));

const comment = (body: string): CommentItem => ({
  author: { avatarBackgroundColor: 'c', displayName: 'Ann', id: 'me', initials: 'A' },
  body,
  bodyData: null,
  createdAt: '',
  editedAt: null,
  id: 'c1',
  issueId: 'i1',
  parentId: null,
  reactions: [],
  replies: [],
  replyCount: 0,
  resolvedAt: null,
  updatedAt: '',
});

function Host({ body = 'old' }: { body?: string }) {
  const [replyTo, setReplyTo] = useState<string | null>(null);
  return (
    <CommentCard
      comment={comment(body)}
      currentUserId="me"
      issueId="i1"
      mentionUsers={[{ id: 'u1', label: 'Bob' }]}
      onCloseReply={() => setReplyTo(null)}
      onDelete={vi.fn()}
      onOpenReply={setReplyTo}
      onSubmitReply={vi.fn()}
      onToggleReaction={vi.fn()}
      onToggleResolve={vi.fn()}
      onUpdate={vi.fn()}
      showReplyTo={replyTo}
      teamId="t1"
    />
  );
}

const editor = () => screen.getByRole('textbox') as HTMLTextAreaElement;
function menu(item: string) {
  const triggers = screen.getAllByRole('button');
  fireEvent.click(
    triggers.find(b => b.title === 'issueDetail.comments.moreActions') as HTMLElement,
  );
  fireEvent.click(screen.getByText(item));
}

beforeEach(() => vi.clearAllMocks());

describe('CommentCard', () => {
  it('starts each edit from the current text, dropping an abandoned draft', () => {
    const { rerender } = render(<Host />);
    menu('common.edit');
    expect(editor().dataset.mentions).toBe('1');
    fireEvent.change(editor(), { target: { value: 'draft' } });
    fireEvent.click(screen.getByText('common.cancel'));
    rerender(<Host body="newer" />);
    menu('common.edit');
    expect(editor().value).toBe('newer');
  });

  it('quoting again keeps the reply box open and adds to it; Cancel closes it', () => {
    render(<Host />);
    const quote = screen.getByRole('button', { name: 'issueDetail.comments.quoteReply' });
    fireEvent.click(quote);
    fireEvent.change(editor(), { target: { value: 'mine' } });
    fireEvent.click(quote);
    expect(editor().value).toBe('mine<blockquote>old</blockquote><p></p>');
    fireEvent.click(screen.getByText('common.cancel'));
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('converting to a sub-issue keeps the comment and offers a link to the new issue', async () => {
    gqlMutate.mockResolvedValue({ issueCreate: { issue: { id: 'n1', identifier: 'ENG-9' } } });
    render(<Host />);
    menu('issueDetail.comments.convertToSubIssue');
    await act(async () => {});
    expect(screen.getByTestId('body')).toHaveTextContent('old');
    // Without a state the server would put it in triage.
    expect(gqlMutate.mock.calls[0][1].input).toMatchObject({ stateId: 's2' });
    const action = toast.success.mock.calls[0][1] as { onClick: () => void };
    action.onClick();
    expect(push).toHaveBeenCalledWith('/demo/issue/n1');
  });
});
