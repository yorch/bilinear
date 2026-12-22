import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  cycle: { findMany: vi.fn() },
  teamMembership: { findMany: vi.fn() },
  user: { findUnique: vi.fn() },
}));
vi.mock('@/server/lib/prisma', () => ({ prisma: db }));

import { createCalendarFeedToken } from '@/server/lib/calendar-feed-token';
import { GET } from './route';

const ORG = '00000000-0000-4000-8000-0000000000a1';
const get = (token: string) =>
  GET(new Request('http://localhost/x'), { params: Promise.resolve({ token: `${token}.ics` }) });

describe('GET /api/cycles/feed/[token]', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.user.findUnique.mockResolvedValue({ active: true, id: 'u1', name: 'Ada' });
    db.teamMembership.findMany.mockResolvedValue([]);
    db.cycle.findMany.mockResolvedValue([]);
  });

  it('stops working once the user is deactivated', async () => {
    db.user.findUnique.mockResolvedValue({ active: false, id: 'u1', name: 'Ada' });
    expect((await get('t')).status).toBe(404);
    expect(db.cycle.findMany).not.toHaveBeenCalled();
  });

  it('publishes nothing from suspended or archived workspaces', async () => {
    expect((await get(createCalendarFeedToken(null))).status).toBe(200);
    expect(db.teamMembership.findMany.mock.calls[0]?.[0].where).toEqual({
      team: { archivedAt: null, organization: { archivedAt: null, suspendedAt: null } },
      userId: 'u1',
    });
  });

  it('confines a feed minted over SSO to that workspace', async () => {
    await get(createCalendarFeedToken(ORG));
    expect(db.teamMembership.findMany.mock.calls[0]?.[0].where.team.organizationId).toBe(ORG);
  });
});
