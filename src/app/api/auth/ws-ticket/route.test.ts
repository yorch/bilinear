import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyWsTicket } from '@/server/lib/jwt';

const ctx = vi.hoisted(() => ({
  current: {} as { impersonatorId: string | null; ssoOrgId: string | null },
}));
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/middleware/auth', async original => ({
  ...(await original<typeof import('@/server/middleware/auth')>()),
  requireAuthContext: async () => ({
    ctx: { apiKeyScopes: null, orgId: 'org-1', userId: 'ana', ...ctx.current },
  }),
}));

import { GET } from './route';

describe('GET /api/auth/ws-ticket', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', 'test-secret-that-is-long-enough-for-hs256');
  });

  it.each([
    ['an ordinary session', { impersonatorId: null, ssoOrgId: null }, false],
    ['an SSO session', { impersonatorId: null, ssoOrgId: 'org-1' }, true],
    ['an impersonated session', { impersonatorId: 'staff', ssoOrgId: null }, true],
  ])('tells the socket servers whether %s satisfies SSO', async (_label, session, ssoExempt) => {
    ctx.current = session;
    const { ticket } = await (await GET({} as NextRequest)).json();
    expect(await verifyWsTicket(ticket)).toEqual({ orgId: 'org-1', ssoExempt, userId: 'ana' });
  });
});
