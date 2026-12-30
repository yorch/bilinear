import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { GithubImportSection } from './github-import-section';

const gqlMutate = vi.hoisted(() => vi.fn());
vi.mock('@/lib/graphql', () => ({ gqlMutate, gqlQuery: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } }));
vi.mock('@/hooks/use-translations', () => ({
  useTranslations: () => (key: string, params?: object) =>
    key === 'settings.import.github.progress' ? JSON.stringify(params) : key,
}));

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

it('does not count what an earlier part of a split page created as already existing', async () => {
  const chunk = (
    created: number,
    existing: number,
    nextPage: number | null,
    processed: number,
  ) => ({
    githubImportRun: {
      closedAsOpen: 0,
      commentsCreated: 0,
      commentsTruncated: 0,
      created,
      errors: [],
      existing,
      labelsCreated: 0,
      limitReached: false,
      nextPage,
      processed,
    },
  });
  // Both pages are split, with a failure (and so a Continue) inside page 2.
  // Each has 2 new issues and 1 imported long ago; the request that finishes a
  // page reports the earlier part of it as existing too.
  gqlMutate.mockReset();
  for (const response of [chunk(1, 0, 1, 0), chunk(1, 2, 2, 3), chunk(1, 0, 2, 0)]) {
    gqlMutate.mockResolvedValueOnce(response);
  }
  gqlMutate.mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce(chunk(1, 2, null, 3));

  render(<GithubImportSection teams={[{ id: 't1', name: 'Eng' }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'settings.import.importIntoTeam' }));
  fireEvent.click(screen.getByText('Eng'));
  fireEvent.change(screen.getByLabelText(/settings.import.github.repo/), {
    target: { value: 'acme/app' },
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.import.github.start' }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'settings.import.github.continue' }));
  });

  expect(screen.getByText('{"created":4,"existing":2,"processed":6}')).toBeTruthy();
});
