import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const url = vi.hoisted(() => ({ search: '' }));
const net = vi.hoisted(() => ({ gqlQuery: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(url.search),
}));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/graphql', async original => ({
  ...(await original<typeof import('@/lib/graphql')>()),
  gqlMutate: net.gqlQuery,
  gqlQuery: net.gqlQuery,
}));

import { GqlError } from '@/lib/graphql';
import { VerifyCodeForm } from './verify-code-form';

describe('VerifyCodeForm', () => {
  beforeEach(() => {
    url.search = 'email=ada%40x.com';
    net.gqlQuery.mockReset().mockReturnValue(new Promise(() => {}));
  });

  it('takes all six digits of a code pasted with spaces', () => {
    render(<VerifyCodeForm />);
    const input = screen.getByRole<HTMLInputElement>('textbox');
    // A length limit would have the browser cut the paste before we see it.
    expect(input.maxLength).toBe(-1);
    fireEvent.change(input, { target: { value: ' 123 456 ' } });
    expect(input.value).toBe('123456');
  });

  it('says so when the proven account is suspended', async () => {
    net.gqlQuery.mockRejectedValue(
      new GqlError('Suspended', 'FORBIDDEN', { reason: 'ACCOUNT_SUSPENDED' }),
    );
    render(<VerifyCodeForm />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '654321' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await waitFor(() => expect(screen.getByText('auth.accountSuspended')).toBeInTheDocument());
  });
});
