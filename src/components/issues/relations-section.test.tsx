import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RelationsSection } from './relations-section';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/graphql', () => ({ gqlQuery: async () => [] }));
vi.mock('@/lib/transaction-queue', () => ({
  TransactionQueue: class {
    enqueue = enqueue;
  },
}));
vi.mock('./issue-link', () => ({ IssueLink: () => null }));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    issueStore: {
      all: [{ id: 'other', identifier: 'ENG-2', title: 'Other', updatedAt: '2026-01-01' }],
      search: () => [],
    },
  }),
}));

it('keeps the form open while the type is chosen, and creates that type', async () => {
  render(<RelationsSection issueId="i1" />);
  fireEvent.click(await screen.findByRole('button', { name: /issueDetail.relations.addRelation/ }));
  // The picker opens with the form, so the type is outside an open panel.
  expect(screen.getByRole('option', { name: /ENG-2/ })).toBeInTheDocument();
  const type = screen.getByRole('button', { name: /issueDetail.relations.typeLabel/ });
  fireEvent.mouseDown(type);
  fireEvent.click(type);
  const option = screen.getByRole('option', { name: 'issueDetail.relations.blockedBy' });
  fireEvent.mouseDown(option);
  fireEvent.click(option);
  fireEvent.click(screen.getByRole('option', { name: /ENG-2/ }));
  await vi.waitFor(() => expect(enqueue).toHaveBeenCalled());
  expect(enqueue.mock.calls[0]?.[1]).toEqual({
    input: { issueId: 'i1', relatedIssueId: 'other', type: 'blocked_by' },
  });
});
