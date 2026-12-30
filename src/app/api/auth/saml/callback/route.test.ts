import { NextRequest, type NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ORG, TEST_USER } from '@/test/fixtures';
import type { MockPrismaClient } from '@/test/prisma-mock';

const { prisma, parse, redis, window } = await vi.hoisted(async () => ({
  parse: vi.fn(),
  prisma: (await import('@/test/prisma-mock')).createMockPrisma(),
  redis: { getdel: vi.fn(), publish: vi.fn(), set: vi.fn() },
  window: vi.fn(),
}));
vi.mock('@/server/lib/prisma', () => ({ prisma }));
vi.mock('@/server/lib/redis', () => ({ redis }));
vi.mock('@/server/middleware/rate-limit', () => ({ checkFixedWindow: window }));

import { verifyAccessToken, verifyRefreshToken } from '@/server/lib/jwt';
import { MAX_SAML_CALLBACK_BODY_BYTES } from '@/server/lib/limits';
import { SamlParseError, SamlService } from '@/server/services/saml.service';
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

const targetOf = (res: NextResponse) => new URL(res.headers.get('location') as string);

function expectNoSession(res: NextResponse) {
  expect(res.cookies.get('access_token')).toBeUndefined();
  expect(res.cookies.get('refresh_token')).toBeUndefined();
  expect(db.authToken.create).not.toHaveBeenCalled();
}

describe('POST /api/auth/saml/callback', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    window.mockResolvedValue({ count: 1, exceeded: false });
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

  it('counts settings as working only once they let a member in', async () => {
    const worked = () =>
      redis.set.mock.calls.filter(([key]) => String(key).startsWith('saml:worked:')).length;

    db.organizationMember.findFirst.mockResolvedValue(null);
    await callback({ test: true });
    await callback(); // Refused: neither a member nor invited.
    expect(worked()).toBe(0);

    db.organizationMember.findFirst.mockResolvedValue({ id: 'm' });
    await callback({ test: true });
    expect(worked()).toBe(1);

    db.organizationMember.findUnique.mockResolvedValue({ id: 'm', role: 'member' });
    await callback();
    expect(worked()).toBe(2);
  });

  it('sends a refused test run back to settings with the reason', async () => {
    parse.mockRejectedValue(new SamlParseError('SAML response signature is invalid', 'signature'));
    const res = await callback({ test: true });
    const target = targetOf(res);
    expect(target.pathname).toBe('/acme/settings/security');
    expect(target.searchParams.get('ssoTest')).toBe('signature');
    expect(target.searchParams.get('ref')).toMatch(/^[A-Z0-9]{8}$/);
    expectNoSession(res);
  });

  it('answers a refused sign-in with the login page and a reference, not the detail', async () => {
    parse.mockRejectedValue(new SamlParseError('SAML response signature is invalid', 'signature'));
    const res = await callback();
    const target = targetOf(res);
    expect(res.status).toBe(303);
    expect(target.pathname).toBe('/login');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      org: 'acme',
      ref: expect.stringMatching(/^[A-Z0-9]{8}$/),
      sso: 'failed',
    });
    expectNoSession(res);
  });

  it('sends a resubmitted answer to where the first one was going', async () => {
    parse.mockRejectedValue(new SamlParseError('already used', 'used'));
    const target = targetOf(await callback());
    expect(target.pathname).toBe('/login');
    expect(Object.fromEntries(target.searchParams)).toEqual({
      next: '/acme/inbox',
      org: 'acme',
      sso: 'used',
    });
  });

  it.each([
    ['no relay state', undefined],
    ['junk relay state', 'junk'],
    ['a relay state that is not an object', Buffer.from('null').toString('base64url')],
    ['no workspace', Buffer.from('{}').toString('base64url')],
  ])('answers %s with the login page', async (_what, relay) => {
    const form = new FormData();
    form.append('SAMLResponse', 'signed');
    if (relay) {
      form.append('RelayState', relay);
    }
    const res = await POST(
      new NextRequest('http://localhost:3000/api/auth/saml/callback', {
        body: form,
        method: 'POST',
      }),
    );
    const target = targetOf(res as NextResponse);
    expect(target.pathname).toBe('/login');
    expect(target.searchParams.get('sso')).toBe('failed');
  });

  it('throttles before reading the body, on a shared bucket when the IP is unknown', async () => {
    window.mockResolvedValue({ count: 3001, exceeded: true });
    const res = await callback();
    expect(targetOf(res).pathname).toBe('/login');
    expect(targetOf(res).searchParams.get('sso')).toBe('failed');
    expect(window).toHaveBeenCalledWith('rl:saml-callback:unknown-ip', 3000, 60);
    expect(db.organization.findUnique).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
    expectNoSession(res);
  });

  it('leaves room for a whole office behind one address', async () => {
    vi.stubEnv('TRUST_PROXY_HEADERS', '1');
    await POST(
      new NextRequest('http://localhost:3000/api/auth/saml/callback', {
        body: new URLSearchParams({ SAMLResponse: 'x' }),
        headers: { 'x-forwarded-for': '203.0.113.7' },
        method: 'POST',
      }),
    );
    expect(window).toHaveBeenCalledWith('rl:saml-callback:203.0.113.7', 300, 60);
    vi.unstubAllEnvs();
  });

  it('refuses a post over the size cap with 413, before any lookup', async () => {
    const form = new URLSearchParams({ SAMLResponse: 'x'.repeat(MAX_SAML_CALLBACK_BODY_BYTES) });
    const res = (await POST(
      new NextRequest('http://localhost:3000/api/auth/saml/callback', {
        body: form,
        method: 'POST',
      }),
    )) as NextResponse;
    expect(res.status).toBe(413);
    expect(db.organization.findUnique).not.toHaveBeenCalled();
    expect(parse).not.toHaveBeenCalled();
  });

  it('still reads an urlencoded post, the binding IdPs actually use', async () => {
    db.organizationMember.findUnique.mockResolvedValue({ id: 'm', role: 'member' });
    const relay = Buffer.from(JSON.stringify({ orgKey: 'acme' })).toString('base64url');
    const res = (await POST(
      new NextRequest('http://localhost:3000/api/auth/saml/callback', {
        body: new URLSearchParams({ RelayState: relay, SAMLResponse: 'signed' }),
        method: 'POST',
      }),
    )) as NextResponse;
    expect(parse).toHaveBeenCalledWith(expect.anything(), 'signed');
    expect(res.cookies.get('access_token')).toBeDefined();
  });

  it('refuses a suspended workspace', async () => {
    db.organization.findUnique.mockResolvedValue({ ...TEST_ORG, suspendedAt: new Date() });
    expect(targetOf(await callback()).searchParams.get('sso')).toBe('failed');
    expect(parse).not.toHaveBeenCalled();
  });

  describe('with a configuration that is not enabled', () => {
    beforeEach(() => {
      db.samlConfiguration.findUnique.mockResolvedValue({ enabled: false, jitProvisioning: true });
      db.organizationMember.findUnique.mockResolvedValue({ id: 'm', role: 'owner' });
      db.organizationMember.findFirst.mockResolvedValue({ id: 'm' });
      redis.getdel.mockResolvedValue(null);
    });

    it.each([
      ['a sign-in', {}],
      ['a test flag anyone can write', { test: true }],
      ['a made-up permission', { test: 'made-up' }],
    ])('refuses %s', async (_what, relay) => {
      const res = await callback(relay);
      expect(targetOf(res).searchParams.get('sso')).toBe('failed');
      expect(parse).not.toHaveBeenCalled();
      expectNoSession(res);
    });

    it("refuses another workspace's permission", async () => {
      redis.getdel.mockResolvedValue('another-org');
      expect(targetOf(await callback({ test: 'n' })).searchParams.get('sso')).toBe('failed');
      expect(parse).not.toHaveBeenCalled();
    });

    it("runs an owner's test, and still signs nobody in", async () => {
      redis.getdel.mockResolvedValue(TEST_ORG.id);
      const res = await callback({ test: 'nonce' });
      expect(redis.getdel).toHaveBeenCalledWith('saml:test:nonce');
      expect(targetOf(res).searchParams.get('ssoTest')).toBe('member');
      expectNoSession(res);
    });
  });
});
