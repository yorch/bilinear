import { NextRequest, type NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  admin: null as object | null,
  logEntry: vi.fn(async (_args: { data: { action: string } }) => ({})),
  recordAudit: vi.fn(),
  reissue: vi.fn(),
}));
vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    auditLogEntry: { create: h.logEntry },
    user: { findUnique: async () => h.admin },
  },
}));
vi.mock('@/server/services/platform-admin.service', () => ({
  PlatformAdminService: class {
    recordAudit = h.recordAudit;
  },
}));
vi.mock('@/server/services/user.service', () => ({
  UserService: class {
    getOrganizationForUser = async () => ({ id: 'admin-org' });
  },
}));
vi.mock('@/server/services/auth.service', async original => ({
  ...(await original<object>()),
  AuthService: class {
    reissueTokens = h.reissue;
  },
}));

import { signAccessToken } from '@/server/lib/jwt';
import { AccountSuspendedError } from '@/server/services/auth.service';
import { POST } from './route';

async function stop(claims: object = { impersonatorId: 'admin-1' }) {
  const token = await signAccessToken({ orgId: 'o2', userId: 'u2', ...claims });
  return POST(
    new NextRequest('http://localhost:3000/api/admin/impersonate/stop', {
      headers: { cookie: `access_token=${token}; refresh_token=stale` },
      method: 'POST',
    }),
  ) as Promise<NextResponse>;
}

const ended = () => h.logEntry.mock.calls.map(([a]) => a.data.action);

describe('POST /api/admin/impersonate/stop', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.admin = { active: true, displayName: 'Root', isPlatformAdmin: true };
    h.reissue.mockResolvedValue({ accessToken: 'admin-access', refreshToken: 'admin-refresh' });
  });

  it("restores an active platform admin's own session", async () => {
    const res = await stop();
    expect(res.status).toBe(200);
    expect(h.reissue).toHaveBeenCalledWith('admin-1', 'admin-org', null);
    expect(res.cookies.get('access_token')?.value).toBe('admin-access');
    expect(res.cookies.get('refresh_token')?.value).toBe('admin-refresh');
    expect(ended()).toEqual(['impersonation.ended']);
  });

  it.each([
    ['suspended', { active: false, displayName: 'Root', isPlatformAdmin: true }],
    ['demoted', { active: true, displayName: 'Root', isPlatformAdmin: false }],
    ['gone', null],
  ])('signs the browser out when the admin is %s, minting nothing', async (_what, admin) => {
    h.admin = admin;
    const res = await stop();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedOut: true, success: true });
    expect(h.reissue).not.toHaveBeenCalled();
    // Both cookies cleared: the impersonation token does not stay behind.
    expect(res.cookies.get('access_token')?.value).toBe('');
    expect(res.cookies.get('refresh_token')?.value).toBe('');
    expect(ended()).toEqual(['impersonation.ended']);
    expect(h.recordAudit).toHaveBeenCalledTimes(1);
  });

  it('signs out, rather than answering 500, when the admin is suspended mid-request', async () => {
    h.reissue.mockRejectedValue(new AccountSuspendedError());
    const res = await stop();
    expect(res.status).toBe(200);
    expect(res.cookies.get('access_token')?.value).toBe('');
    expect(res.cookies.get('refresh_token')?.value).toBe('');
  });

  it('refuses a session that is not impersonating', async () => {
    const res = await stop({});
    expect(res.status).toBe(400);
    expect(h.reissue).not.toHaveBeenCalled();
  });
});
