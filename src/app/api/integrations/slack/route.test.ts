import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockPrisma } from '@/test/prisma-mock';

const h = vi.hoisted(() => ({ prisma: null as unknown }));
vi.mock('@/server/lib/prisma', () => ({
  get prisma() {
    return h.prisma;
  },
}));
vi.mock('@/server/lib/redis', () => ({ redis: {} }));

import { signAccessToken } from '@/server/lib/jwt';
import { GET } from './route';

async function connect(opts: { active?: boolean; role?: string; suspendedAt?: Date | null }) {
  const prisma = createMockPrisma();
  prisma.user.findUnique.mockResolvedValue({ active: opts.active ?? true });
  prisma.organizationMember.findUnique.mockResolvedValue({
    organization: {
      archivedAt: null,
      samlConfiguration: null,
      suspendedAt: opts.suspendedAt ?? null,
    },
    role: opts.role ?? 'admin',
  });
  h.prisma = prisma;
  const token = await signAccessToken({ orgId: 'org-1', userId: 'u1' });
  const res = await GET(
    new NextRequest('http://localhost:3000/api/integrations/slack', {
      headers: { cookie: `access_token=${token}` },
    }),
  );
  return res.status;
}

describe('GET /api/integrations/slack', () => {
  beforeEach(() => {
    vi.stubEnv('SLACK_CLIENT_ID', 'client');
  });

  it('starts for an admin', async () => {
    expect(await connect({})).toBe(307);
  });

  it('refuses a deactivated user, a suspended workspace and a plain member', async () => {
    // Each still holds a signed, unexpired token.
    expect(await connect({ active: false })).toBe(401);
    expect(await connect({ suspendedAt: new Date() })).toBe(401);
    expect(await connect({ role: 'member' })).toBe(403);
  });
});
