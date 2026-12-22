import { NextRequest, type NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  auth: {} as object,
  logEntry: vi.fn(async (_args: { data: object }) => ({})),
  resolveTarget: vi.fn(),
}));
vi.mock('@/server/middleware/auth', () => ({ extractAuthContext: async () => h.auth }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    auditLogEntry: { create: h.logEntry },
    user: { findUnique: async () => ({ displayName: 'Root', isPlatformAdmin: true }) },
  },
}));
vi.mock('@/server/services/platform-admin.service', () => ({
  ImpersonationTargetError: class extends Error {},
  PlatformAdminService: class {
    recordAudit = vi.fn();
    resolveImpersonationTarget = h.resolveTarget;
  },
}));

import { POST } from './route';

function start(extra: object = {}) {
  h.auth = { apiKeyScopes: null, impersonatorId: null, orgId: 'o', userId: 'admin-1', ...extra };
  return POST(
    new NextRequest('http://localhost:3000/api/admin/impersonate', {
      body: JSON.stringify({ userId: 'u2' }),
      method: 'POST',
    }),
  ) as Promise<NextResponse>;
}

describe('POST /api/admin/impersonate', () => {
  beforeEach(() => {
    h.resolveTarget.mockReset();
    h.resolveTarget.mockResolvedValue({ org: { id: 'o2', urlKey: 'acme' }, user: { id: 'u2' } });
  });

  it('starts for a platform admin', async () => {
    const res = await start();
    expect(res.status).toBe(200);
    expect(res.cookies.get('access_token')?.value).toBeTruthy();
    expect(h.logEntry.mock.calls.map(([a]) => a.data)).toEqual([
      expect.objectContaining({
        action: 'impersonation.started',
        metadata: { impersonatorId: 'admin-1', impersonatorName: 'Root' },
        organizationId: 'o2',
        userId: 'u2',
      }),
    ]);
  });

  it.each([
    ['an API key', { apiKeyScopes: ['read', 'write'] }],
    ['an SSO session', { ssoOrgId: 'o' }],
    ['a nested impersonation', { impersonatorId: 'admin-2' }],
  ])('refuses %s, even of a real platform admin', async (_label, extra) => {
    const res = await start(extra);
    expect(res.status).toBe(403);
    expect(res.cookies.get('access_token')).toBeUndefined();
    expect(h.resolveTarget).not.toHaveBeenCalled();
  });
});
