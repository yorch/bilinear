import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import type { IssueDetail } from '@/types/issues';
import { IssueDetailPanel } from './issue-detail-panel';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/graphql', () => ({ gql: () => new Promise(() => {}) }));
vi.mock('./archived-issue-banner', () => ({ ArchivedIssueBanner: () => null }));
vi.mock('./issue-actions-menu', () => ({ IssueActionsMenu: () => null }));
vi.mock('./issue-detail-content', () => ({
  IssueDetailContent: function Content({ openProperty }: { openProperty?: string | null }) {
    const [draft, setDraft] = useState('');
    return (
      <>
        <input aria-label="draft" onChange={e => setDraft(e.target.value)} value={draft} />
        <span data-testid="open-property">{openProperty}</span>
      </>
    );
  },
}));

const issue = (id: string) =>
  ({ id, identifier: `ENG-${id}`, title: `Title ${id}` }) as IssueDetail;
const panel = (current: IssueDetail | null, props = {}) => (
  <>
    <button type="button">row</button>
    <IssueDetailPanel
      issue={current}
      labels={[]}
      onClose={() => {}}
      onUpdate={() => {}}
      states={[]}
      users={[]}
      {...props}
    />
  </>
);

it('is a named dialog that takes focus on open and gives it back on close', () => {
  const { rerender } = render(panel(null));
  const row = screen.getByRole('button', { name: 'row' });
  row.focus();
  rerender(panel(issue('1')));
  expect(screen.getByRole('dialog', { name: 'ENG-1 Title 1' })).toHaveFocus();
  rerender(panel(null));
  expect(row).toHaveFocus();
});

it('does not carry a draft from one issue to the next', () => {
  const { rerender } = render(panel(issue('1')));
  fireEvent.change(screen.getByLabelText('draft'), { target: { value: 'half a comment' } });
  rerender(panel(issue('2')));
  expect(screen.getByLabelText('draft')).toHaveValue('');
});

it('hands the forced property through to the content', () => {
  render(panel(issue('1'), { openProperty: 'project' }));
  expect(screen.getByTestId('open-property')).toHaveTextContent('project');
});
