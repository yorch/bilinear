import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { GithubImportSection } from './github-import-section';

const gqlMutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlMutate, gqlQuery: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));

it('starts over when the filter a stopped run was paging through changes', async () => {
  gqlMutate.mockResolvedValue({
    githubImportRun: {
      closedAsOpen: 0,
      commentsCreated: 0,
      commentsTruncated: 0,
      created: 1,
      errors: [],
      existing: 0,
      labelsCreated: 0,
      limitReached: true,
      nextPage: 3,
      processed: 1,
    },
  });
  render(<GithubImportSection teams={[{ id: 't1', name: 'Eng' }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'settings.import.importIntoTeam' }));
  fireEvent.click(screen.getByText('Eng'));
  fireEvent.change(screen.getByLabelText(/settings.import.github.repo/), {
    target: { value: 'acme/app' },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.import.github.start' }));
  });
  expect(screen.getByRole('button', { name: 'settings.import.github.continue' })).toBeTruthy();

  fireEvent.click(screen.getByLabelText('settings.import.github.includeClosed'));
  expect(screen.getByRole('button', { name: 'settings.import.github.start' })).toBeTruthy();
});
