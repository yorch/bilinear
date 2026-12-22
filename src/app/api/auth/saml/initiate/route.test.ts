import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findOrg = vi.fn();
const getConfig = vi.fn();
const checkFixedWindow = vi.fn();
const extractAuthContext = vi.fn();

vi.mock('@/server/lib/env', () => ({ env: { APP_URL: 'https://app.test' } }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: { organization: { findUnique: (...a: unknown[]) => findOrg(...a) } },
}));
vi.mock('@/server/lib/request-context', () => ({
  bindRequestContext: vi.fn(),
  withRequestContext: (_name: string, fn: unknown) => fn,
}));
let trustedIp: string | null = '203.0.113.9';
vi.mock('@/server/lib/request-security', () => ({
  rateLimitKeyIp: () =>
    trustedIp ? { ip: trustedIp, known: true } : { ip: 'unknown-ip', known: false },
}));
vi.mock('@/server/middleware/auth', () => ({
  extractAuthContext: (...a: unknown[]) => extractAuthContext(...a),
}));
vi.mock('@/server/middleware/rate-limit', () => ({
  checkFixedWindow: (...a: unknown[]) => checkFixedWindow(...a),
}));
vi.mock('@/server/services/saml.service', () => ({
  SamlService: class {
    allowTestRun(orgId: string) {
      return Promise.resolve(`nonce-for-${orgId}`);
    }
    getConfig(...a: unknown[]) {
      return getConfig(...a);
    }
    buildAuthnRequest(config: { idpSsoUrl: string }, _sp: string, _acs: string, relay: string) {
      new URL(config.idpSsoUrl);
      return `https://idp.test/sso?SAMLRequest=x&RelayState=${relay}`;
    }
  },
}));

import { GET } from './route';

const req = (qs: string) =>
  // The container's own address, as behind a proxy: redirects must not use it.
  new NextRequest(`http://0.0.0.0:3000/api/auth/saml/initiate?${qs}`) as NextRequest;

describe('GET /api/auth/saml/initiate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trustedIp = '203.0.113.9';
    checkFixedWindow.mockResolvedValue({ count: 1, exceeded: false });
  });

  async function outcome(qs: string, org: unknown, config: unknown) {
    findOrg.mockResolvedValue(org);
    getConfig.mockResolvedValue(config);
    const res = await GET(req(qs));
    return { body: await res.text(), location: res.headers.get('location'), status: res.status };
  }

  it('answers unknown, unconfigured and disabled workspaces identically (probe)', async () => {
    const unknown = await outcome('org=ghost&probe=1', null, null);
    const unconfigured = await outcome('org=acme&probe=1', { id: 'o1' }, null);
    const disabled = await outcome('org=acme&probe=1', { id: 'o1' }, { enabled: false });
    expect(unknown.status).toBe(404);
    expect(unconfigured).toEqual(unknown);
    expect(disabled).toEqual(unknown);
  });

  it('redirects a plain navigation to /login?sso=unavailable for every failure class', async () => {
    const results = [
      await outcome('org=ghost', null, null),
      await outcome('org=acme', { id: 'o1' }, null),
      await outcome('org=acme', { id: 'o1' }, { enabled: false }),
      await outcome('', null, null),
    ];
    for (const r of results) {
      expect(r.status).toBe(302);
      expect(r.location).toBe('https://app.test/login?sso=unavailable');
    }
  });

  it('does not let a miss skip the config lookup or the latency floor', async () => {
    const started = Date.now();
    await outcome('org=ghost&probe=1', null, null);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    expect(getConfig).toHaveBeenCalledTimes(1);
  });

  it('still redirects an enabled workspace to the IdP', async () => {
    const r = await outcome(
      'org=acme&probe=1',
      { id: 'o1' },
      {
        emailAttribute: 'email',
        enabled: true,
        idpCert: 'c',
        idpEntityId: 'i',
        idpSsoUrl: 'https://idp.test/sso',
        jitProvisioning: false,
        nameAttribute: 'name',
      },
    );
    expect(r.status).toBe(302);
    expect(r.location).toContain('https://idp.test/sso');
  });

  it('carries the test flag to the callback only when asked', async () => {
    const config = {
      enabled: true,
      idpCert: 'c',
      idpEntityId: 'i',
      idpSsoUrl: 'https://idp.test/sso',
    };
    const relay = async (qs: string) => {
      const { location } = await outcome(qs, { id: 'o1' }, config);
      const state = new URL(location as string).searchParams.get('RelayState') as string;
      return JSON.parse(Buffer.from(state, 'base64url').toString());
    };
    expect(await relay('org=acme&test=1')).toMatchObject({ orgKey: 'acme', test: true });
    expect(await relay('org=acme')).not.toHaveProperty('test');
  });

  describe('testing settings that are not enabled', () => {
    const OWNER = { apiKeyScopes: null, impersonatorId: null, orgId: 'o1', orgRole: 'owner' };
    const draft = { enabled: false, idpSsoUrl: 'https://idp.test/sso' };

    it('lets an owner through, with a one-time permission in the relay state', async () => {
      extractAuthContext.mockResolvedValue(OWNER);
      const { location } = await outcome('org=acme&test=1', { id: 'o1' }, draft);
      const state = new URL(location as string).searchParams.get('RelayState') as string;
      expect(JSON.parse(Buffer.from(state, 'base64url').toString()).test).toBe('nonce-for-o1');
    });

    it.each([
      ['an admin', { orgRole: 'admin' }],
      ['an owner of another workspace', { orgId: 'o2' }],
      ['an impersonating platform admin', { impersonatorId: 'p' }],
      ['an API key', { apiKeyScopes: [] }],
      ['nobody', { orgId: null, orgRole: null }],
    ])('answers %s as if there were no SSO', async (_who, over) => {
      extractAuthContext.mockResolvedValue({ ...OWNER, ...over });
      const { location } = await outcome('org=acme&test=1', { id: 'o1' }, draft);
      expect(location).toBe('https://app.test/login?sso=unavailable');
    });

    it('does not let an owner start a real sign-in from them', async () => {
      extractAuthContext.mockResolvedValue(OWNER);
      const { location } = await outcome('org=acme', { id: 'o1' }, draft);
      expect(location).toBe('https://app.test/login?sso=unavailable');
    });
  });

  it('treats an unusable stored IdP URL, and a suspended workspace, as unavailable', async () => {
    const config = { enabled: true, idpSsoUrl: 'https://idp.test/sso' };
    const broken = await outcome('org=acme', { id: 'o1' }, { ...config, idpSsoUrl: 'nope' });
    expect(broken.location).toBe('https://app.test/login?sso=unavailable');
    const suspended = await outcome('org=acme', { id: 'o1', suspendedAt: new Date() }, config);
    expect(suspended.location).toBe('https://app.test/login?sso=unavailable');
  });

  it('rate-limits per IP', async () => {
    checkFixedWindow.mockResolvedValue({ count: 99, exceeded: true });
    const res = await GET(req('org=acme&probe=1'));
    expect(res.status).toBe(429);
    expect(checkFixedWindow).toHaveBeenCalledWith('rl:saml-initiate:203.0.113.9', 20, 60);
    expect(findOrg).not.toHaveBeenCalled();
  });

  it('still rate-limits when the client IP is unknown (no TRUST_PROXY_HEADERS)', async () => {
    trustedIp = null;
    // Real fixed-window semantics over an in-memory counter.
    let count = 0;
    checkFixedWindow.mockImplementation(async (_k: string, limit: number) => ({
      count: ++count,
      exceeded: count > limit,
    }));
    findOrg.mockResolvedValue({ id: 'o1' });
    getConfig.mockResolvedValue({
      emailAttribute: 'email',
      enabled: true,
      idpCert: 'c',
      idpEntityId: 'i',
      idpSsoUrl: 'https://idp.test/sso',
      nameAttribute: 'name',
    });
    const statuses: number[] = [];
    for (let i = 0; i < 125; i++) {
      statuses.push((await GET(req('org=acme&probe=1'))).status);
    }
    expect(checkFixedWindow).toHaveBeenCalledWith('rl:saml-initiate:unknown-ip', 120, 60);
    expect(statuses.filter(s => s === 429)).toHaveLength(5);
    expect(statuses.slice(0, 120).every(s => s === 302)).toBe(true);
  });
});
