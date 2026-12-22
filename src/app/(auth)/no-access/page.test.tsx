import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  access: { status: 'unknown' } as object,
  claim: { orgId: null, userId: 'u1' } as object | null,
  home: null as object | null,
}));

vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT:${to}`);
  },
}));
vi.mock('@/components/auth/sign-out-button', () => ({ SignOutButton: () => null }));
vi.mock('@/providers/branding-provider', () => ({ useAppName: () => 'App' }));
vi.mock('@/lib/i18n/server', () => ({
  getServerTranslations: async () => ({
    t: (key: string, params?: Record<string, string>) =>
      [key, ...Object.values(params ?? {})].join('|'),
  }),
}));
vi.mock('@/lib/page-metadata', () => ({ titleMetadata: vi.fn() }));
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/lib/session-claim', () => ({ readSessionClaim: async () => state.claim }));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    explainAccess = async () => state.access;
    findById = async () => ({ email: 'ada@x.com' });
    getOrganizationForUser = async () => state.home;
  },
}));

import NoAccessPage from './page';

const visit = () => NoAccessPage({ searchParams: Promise.resolve({ workspace: 'acme' }) });

describe('NoAccessPage', () => {
  beforeEach(() => {
    state.access = { status: 'unknown' };
    state.claim = { orgId: null, userId: 'u1' };
    state.home = null;
  });

  it('tells a removed member which workspace, and offers the one they still have', async () => {
    state.access = { name: 'Acme', status: 'removed' };
    state.home = { name: 'Beta', urlKey: 'beta' };
    render(await visit());
    expect(screen.getByRole('heading')).toHaveTextContent('noAccess.removedTitle|Acme');
    expect(screen.getByRole('link', { name: 'noAccess.open|Beta' })).toHaveAttribute(
      'href',
      '/beta',
    );
  });

  it('names only what was in the URL when the visitor has no tie to it', async () => {
    render(await visit());
    expect(screen.getByRole('heading')).toHaveTextContent('noAccess.title');
    expect(screen.getByText('noAccess.unknown|acme')).toBeInTheDocument();
  });

  it('moves on when the workspace opens after all, or nobody is signed in', async () => {
    state.access = { status: 'open', urlKey: 'acme' };
    await expect(visit()).rejects.toThrow(/^REDIRECT:\/acme$/);
    state.claim = null;
    await expect(visit()).rejects.toThrow(
      `REDIRECT:/login?next=${encodeURIComponent('/no-access?workspace=acme')}`,
    );
  });
});
