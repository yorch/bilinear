import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AiInsights } from './ai-insights';

const { gql, toastError } = vi.hoisted(() => ({ gql: vi.fn(), toastError: vi.fn() }));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/graphql', () => ({ gql }));
vi.mock('@/lib/toast', () => ({ toast: { error: toastError } }));

describe('AiInsights', () => {
  beforeEach(() => {
    toastError.mockReset();
  });

  it.each([
    ['RATELIMITED', 'summarize', 'limitReached'],
    ['RATELIMITED', 'findDuplicates', 'limitReached'],
    ['BAD_USER_INPUT', 'summarize', 'couldNotSummarize'],
    ['BAD_USER_INPUT', 'findDuplicates', 'couldNotFindDuplicates'],
  ])('answers %s on %s with %s', async (code, action, message) => {
    gql.mockImplementation(async (query: string) =>
      query.startsWith('query')
        ? { data: { aiAvailable: true } }
        : { data: null, errors: [{ extensions: { code }, message: 'server text' }] },
    );
    render(<AiInsights issueId="i1" />);
    fireEvent.click(await screen.findByText(new RegExp(`issueDetail.ai.${action}$`)));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(`issueDetail.ai.${message}`));
  });
});
