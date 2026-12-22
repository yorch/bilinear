import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { IssueDetail } from '@/types/issues';
import { IssueActionsMenu } from './issue-actions-menu';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-issue-removal', () => ({
  useIssueRemoval: () => ({
    archive: vi.fn(),
    deleteDialogProps: {},
    requestDelete: vi.fn(),
    unarchive: vi.fn(),
  }),
}));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({ issueStore: { findById: () => null } }),
}));
vi.mock('@/components/shared/confirm-dialog', () => ({ ConfirmDialog: () => null }));
vi.mock('./issue-context-menu', () => ({
  IssueContextMenu: ({ onClose }: { onClose: () => void }) => (
    <button onClick={onClose} ref={el => el?.focus()} type="button">
      item
    </button>
  ),
}));

it('gives focus back to the button when the menu closes', () => {
  render(
    <IssueActionsMenu
      issue={{ id: 'i1', labels: [] } as unknown as IssueDetail}
      labels={[]}
      onRemoved={() => {}}
      onUpdate={() => {}}
      states={[]}
      users={[]}
    />,
  );
  const trigger = screen.getByRole('button', { name: 'issues.moreActions' });
  fireEvent.click(trigger);
  const item = screen.getByRole('button', { name: 'item' });
  expect(item).toHaveFocus();
  fireEvent.click(item);
  expect(trigger).toHaveFocus();
});
