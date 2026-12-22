import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ArchivedIssueBanner } from './archived-issue-banner';

const state = vi.hoisted(() => ({ archivedAt: null as string | null, unarchive: vi.fn() }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-issue-removal', () => ({
  useIssueRemoval: () => ({ unarchive: state.unarchive }),
}));
vi.mock('@/lib/viewer-team-roles', async original => ({
  ...(await original<typeof import('@/lib/viewer-team-roles')>()),
  canWriteToTeam: () => true,
  isTeamRolePending: () => false,
}));
vi.mock('@/providers/store-provider', () => ({
  useStore: () => ({
    issueStore: { findById: (id: string) => ({ archivedAt: state.archivedAt, id, teamId: 't1' }) },
  }),
}));

it('shows on an archived issue only, with the way back', () => {
  const { container, rerender } = render(<ArchivedIssueBanner issueId="i1" />);
  expect(container).toBeEmptyDOMElement();
  state.archivedAt = '2026-09-02T00:00:00Z';
  rerender(<ArchivedIssueBanner issueId="i2" />);
  expect(screen.getByRole('status')).toHaveTextContent('issues.archivedNotice');
  fireEvent.click(screen.getByRole('button', { name: 'issues.unarchive' }));
  expect(state.unarchive).toHaveBeenCalledWith('i2');
});
