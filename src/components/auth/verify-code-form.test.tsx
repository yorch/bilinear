import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const url = vi.hoisted(() => ({ search: '' }));
const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }));
const net = vi.hoisted(() => ({ gqlQuery: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(url.search),
}));
vi.mock('@/hooks/use-translations', () => ({ useTranslations: () => (key: string) => key }));
vi.mock('@/lib/graphql', async original => ({
  ...(await original<typeof import('@/lib/graphql')>()),
  gqlMutate: net.gqlQuery,
  gqlQuery: net.gqlQuery,
}));

import { GqlError } from '@/lib/graphql';
import { LoginForm } from './login-form';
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

  it('leaves nothing for Back to return to', async () => {
    render(<LoginForm providers={{ github: false, google: false }} />).unmount();
    expect(router.refresh).not.toHaveBeenCalled();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    net.gqlQuery.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });
    render(<VerifyCodeForm />).container;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '123456' } });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(router.push).not.toHaveBeenCalled();

    // The sign-in page before it, as Back restores it.
    render(<LoginForm providers={{ github: false, google: false }} />);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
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
