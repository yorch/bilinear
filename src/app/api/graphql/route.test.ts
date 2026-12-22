import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphQLContext } from '@/server/graphql/context';
import { createMockContext } from '@/test/context-mock';

const h = vi.hoisted(() => ({ ctx: null as unknown, window: vi.fn() }));
vi.mock('@/server/graphql/context', () => ({ createContext: async () => h.ctx }));
vi.mock('@/server/middleware/rate-limit', async original => ({
  ...(await original<object>()),
  checkFixedWindow: h.window,
  checkRateLimit: async () => ({ exceeded: false, headers: {} }),
}));
vi.mock('@/server/lib/redis', () => ({ redis: {} }));

import { POST } from './route';

async function send(ctx: object, query: string, headers: Record<string, string> = {}) {
  h.ctx = { ...createMockContext(), ...ctx } as unknown as GraphQLContext;
  const res = await POST(
    new NextRequest('http://localhost:3000/api/graphql', {
      body: JSON.stringify({ query }),
      headers: { 'content-type': 'application/json', ...headers },
      method: 'POST',
    }),
  );
  const body = (await res.json()) as {
    data?: unknown;
    errors?: { extensions: { code: string } }[];
  };
  return { body, code: body.errors?.[0]?.extensions.code, status: res.status };
}

describe('POST /api/graphql', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.window.mockResolvedValue({ count: 1, exceeded: false });
  });

  it('refuses a mutation from a read-only API key and still answers its queries', async () => {
    const key = { apiKeyScopes: ['read'] };
    const refused = await send(key, 'mutation { logout { success } }');
    expect(refused.code).toBe('FORBIDDEN');
    expect(refused.status).toBe(403);
    expect((await send(key, '{ __typename }')).body.data).toEqual({ __typename: 'Query' });
  });

  it('refuses an origin that is not ours', async () => {
    const evil = await send({}, '{ __typename }', { origin: 'https://evil.example' });
    expect(evil.body.data).toBeFalsy();
    expect(evil.body.errors).toHaveLength(1);
  });

  it('limits anonymous requests even when the client IP is unknown', async () => {
    h.window.mockResolvedValue({ count: 1201, exceeded: true });
    const res = await send({ clientIp: null, orgId: null, userId: null }, '{ __typename }');
    expect(res.code).toBe('RATELIMITED');
    expect(h.window).toHaveBeenCalledWith(expect.stringMatching(/^rl:anon:.+/), 1200, 60);
  });

  it('does not count a signed-in request against the anonymous bucket', async () => {
    await send({}, '{ __typename }');
    expect(h.window).not.toHaveBeenCalled();
  });
});
