import { NextRequest, type NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ORG, TEST_USER } from '@/test/fixtures';
import type { MockPrismaClient } from '@/test/prisma-mock';

const { prisma, parse } = await vi.hoisted(async () => ({
  parse: vi.fn(),
  prisma: (await import('@/test/prisma-mock')).createMockPrisma(),
}));
vi.mock('@/server/lib/prisma', () => ({ prisma }));
vi.mock('@/server/lib/redis', () => ({ redis: { publish: vi.fn().mockResolvedValue(1) } }));

import { verifyAccessToken, verifyRefreshToken } from '@/server/lib/jwt';
import { SamlService } from '@/server/services/saml.service';
import { mockSyncActionInserts } from '@/test/sync-action-mock';
import { POST } from './route';

const db = prisma as MockPrismaClient;

function callback(relayExtra: object = {}) {
  const relay = Buffer.from(
    JSON.stringify({ orgKey: 'acme', redirect: '/acme/inbox', ...relayExtra }),
  ).toString('base64url');
  const form = new FormData();
  form.append('SAMLResponse', 'signed');
  form.append('RelayState', relay);
  return POST(
    new NextRequest('http://localhost:3000/api/auth/saml/callback', { body: form, method: 'POST' }),
  ) as Promise<NextResponse>;
}

describe('POST /api/auth/saml/callback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // The signature checks have their own suite; this one starts from a valid
    // assertion, which is exactly what a hostile workspace owner can produce.
    vi.spyOn(SamlService.prototype, 'parseAndValidateResponse').mockImplementation(parse);
    parse.mockResolvedValue({ email: TEST_USER.email, name: 'V', nameId: 'v' });
    mockSyncActionInserts(db);
    db.organization.findUnique.mockResolvedValue({
      ...TEST_ORG,
      archivedAt: null,
      suspendedAt: null,
      urlKey: 'acme',
    });
    db.samlConfiguration.findUnique.mockResolvedValue({ enabled: true, jitProvisioning: true });
    db.user.findUnique.mockResolvedValue({ ...TEST_USER, active: true });
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
    db.user.updateMany.mockResolvedValue({ count: 0 });
    db.organizationInvite.findFirst.mockResolvedValue(null);
    db.organizationMember.findUnique.mockResolvedValue(null);
    db.authToken.create.mockResolvedValue({});
    db.auditLogEntry.create.mockResolvedValue({});
  });

  it('gives an existing non-member no membership and no session, only an explanation', async () => {
    const res = await callback();

    const target = new URL(res.headers.get('location') as string);
    expect(target.pathname).toBe('/login');
    expect(target.searchParams.get('sso')).toBe('denied');
    expect(res.cookies.get('access_token')).toBeUndefined();
    expect(res.cookies.get('refresh_token')).toBeUndefined();
    expect(db.organizationMember.create).not.toHaveBeenCalled();
    expect(db.authToken.create).not.toHaveBeenCalled();
  });

  it('signs a member in with a session bound to this org, on both tokens', async () => {
    db.organizationMember.findUnique.mockResolvedValue({ id: 'm', role: 'member' });

    const res = await callback();

    expect(new URL(res.headers.get('location') as string).pathname).toBe('/acme/inbox');
    const access = await verifyAccessToken(res.cookies.get('access_token')?.value as string);
    expect(access).toMatchObject({ orgId: TEST_ORG.id, ssoOrgId: TEST_ORG.id });
    const refresh = await verifyRefreshToken(res.cookies.get('refresh_token')?.value as string);
    expect(refresh.ssoOrgId).toBe(TEST_ORG.id);
  });

  it.each([
    ['member', { id: 'm' }],
    ['stranger', null],
  ])('reports a test run for a %s without touching the session', async (result, member) => {
    db.organizationMember.findFirst.mockResolvedValue(member);
    // Would be joined and signed in by a real run.
    db.organizationInvite.findFirst.mockResolvedValue({ id: 'i', role: 'member' });

    const res = await callback({ test: true });

    const target = new URL(res.headers.get('location') as string);
    expect(target.pathname + target.search).toBe(`/acme/settings/security?ssoTest=${result}`);
    expect(res.cookies.get('access_token')).toBeUndefined();
    expect(res.cookies.get('refresh_token')).toBeUndefined();
    expect(db.authToken.create).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
    expect(db.organizationMember.create).not.toHaveBeenCalled();
    expect(db.organizationInvite.updateMany).not.toHaveBeenCalled();
  });

  it('fails a test run whose assertion is not valid', async () => {
    parse.mockRejectedValue(new Error('SAML response signature is invalid'));
    const res = await callback({ test: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'SAML response signature is invalid' });
  });

  it('refuses a suspended workspace', async () => {
    db.organization.findUnique.mockResolvedValue({ ...TEST_ORG, suspendedAt: new Date() });
    expect((await callback()).status).toBe(404);
    expect(parse).not.toHaveBeenCalled();
  });
});
