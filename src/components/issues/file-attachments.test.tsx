import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FileAttachments } from './file-attachments';

vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/hooks/use-formatters', () => ({ useFormatters: () => ({ formatFileSize: String }) }));
vi.mock('@/lib/graphql', () => ({ gqlMutate: vi.fn(), gqlQuery: async () => [] }));
const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

afterEach(() => vi.unstubAllGlobals());

it('keeps the files that uploaded and reports the one the network dropped', async () => {
  const done = { id: 'f1', mimeType: 'text/plain', name: 'a.txt', size: 1, url: '/a' };
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce({ json: async () => done, ok: true })
      .mockRejectedValueOnce(new TypeError('Failed to fetch')),
  );
  render(<FileAttachments issueId="i1" />);
  await act(async () => {}); // the initial load
  await act(async () => {
    fireEvent.change(screen.getByLabelText('issueDetail.attachments.attachFile'), {
      target: { files: [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')] },
    });
  });
  expect(screen.getByText('a.txt')).toBeInTheDocument();
  expect(toastError).toHaveBeenCalledWith('issueDetail.attachments.uploadFailed');
});
