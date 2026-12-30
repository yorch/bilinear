import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const findOrg = vi.fn();
const getConfig = vi.fn();
const checkFixedWindow = vi.fn();

vi.mock('@/server/lib/env', () => ({ env: { APP_URL: 'https://app.test' } }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: { organization: { findUnique: (...a: unknown[]) => findOrg(...a) } },
}));
let trustedIp: string | null = '203.0.113.9';
vi.mock('@/server/lib/request-security', () => ({
  rateLimitKeyIp: () =>
    trustedIp ? { ip: trustedIp, known: true } : { ip: 'unknown-ip', known: false },
}));
vi.mock('@/server/middleware/rate-limit', () => ({
  checkFixedWindow: (...a: unknown[]) => checkFixedWindow(...a),
}));
vi.mock('@/server/services/saml.service', () => ({
  SamlService: class {
    getConfig(...a: unknown[]) {
      return getConfig(...a);
    }
    generateSpMetadata(orgId: string, entityId: string, acsUrl: string) {
      return `<EntityDescriptor org="${orgId}" entityID="${entityId}" acs="${acsUrl}"/>`;
    }
  },
}));

import { GET } from './route';

const ORG = { archivedAt: null, id: 'org-1', suspendedAt: null, urlKey: 'acme' };
const CONFIG = { enabled: true };

async function outcome(org: unknown, config: unknown, qs = 'org=acme') {
  findOrg.mockResolvedValue(org);
  getConfig.mockResolvedValue(config);
  const res = await GET(new NextRequest(`http://0.0.0.0:3000/api/auth/saml/metadata?${qs}`));
  return { body: await res.text(), status: res.status };
}

describe('GET /api/auth/saml/metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    trustedIp = '203.0.113.9';
    checkFixedWindow.mockResolvedValue({ count: 1, exceeded: false });
  });

  it('serves the SP metadata for a workspace with SAML configured', async () => {
    const res = await outcome(ORG, CONFIG);
    expect(res.status).toBe(200);
    expect(res.body).toContain('entityID="https://app.test/api/auth/saml/metadata?org=acme"');
    expect(res.body).toContain('acs="https://app.test/api/auth/saml/callback"');
  });

  it('gives every miss the same 404, after the same lookups', async () => {
    const misses = [
      await outcome(null, null),
      await outcome(ORG, null),
      await outcome({ ...ORG, archivedAt: new Date() }, CONFIG),
      await outcome({ ...ORG, suspendedAt: new Date() }, CONFIG),
    ];
    for (const miss of misses) {
      expect(miss).toEqual({ body: misses[0].body, status: 404 });
    }
    // The config lookup runs for an unknown workspace too, so a miss is not faster.
    expect(getConfig).toHaveBeenCalledTimes(4);
    expect(getConfig.mock.calls[0][0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('is rate limited per IP, with a larger shared bucket when the IP is unknown', async () => {
    await outcome(ORG, CONFIG);
    expect(checkFixedWindow).toHaveBeenLastCalledWith('rl:saml-metadata:203.0.113.9', 20, 60);

    trustedIp = null;
    await outcome(ORG, CONFIG);
    expect(checkFixedWindow).toHaveBeenLastCalledWith('rl:saml-metadata:unknown-ip', 120, 60);

    checkFixedWindow.mockResolvedValue({ count: 121, exceeded: true });
    findOrg.mockClear();
    const res = await outcome(ORG, CONFIG);
    expect(res.status).toBe(429);
    expect(findOrg).not.toHaveBeenCalled();
  });
});
