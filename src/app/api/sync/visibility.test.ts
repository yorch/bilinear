/**
 * The bootstrap and delta routes over the real `SyncService` and visibility
 * lookup; only the database and the session are fake. Guards the wiring: that
 * the caller's scope is resolved and actually reaches the queries and filters.
 */

import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockPrisma, type MockPrismaClient } from '@/test/prisma-mock';

const holder = vi.hoisted(() => ({ prisma: {} as Record<string, unknown> }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: new Proxy({}, { get: (_t, key: string) => holder.prisma[key] }),
}));
vi.mock('@/server/lib/redis', () => ({ redis: {} }));
vi.mock('@/server/middleware/auth', () => ({
  requireAuthContext: vi.fn(async () => ({ ctx: { orgId: 'org-1', userId: 'ana' } })),
}));
vi.mock('@/lib/db', () => ({ db: {} }));

import { CACHED_MODELS } from '@/lib/sync-manager';
import { GET as bootstrap } from './bootstrap/route';
import { GET as delta } from './delta/route';

interface FindMany {
  findMany?: { mockResolvedValue: (rows: unknown) => void };
}

let prisma: MockPrismaClient;
const request = (path: string) => ({ url: `http://localhost${path}` }) as unknown as NextRequest;

function everyModelReturns(rows: unknown[]) {
  for (const model of Object.values(prisma) as FindMany[]) {
    model?.findMany?.mockResolvedValue(rows);
  }
}

/** Every `where` a model was queried with. */
function whereOf(
  model:
    | 'customFieldValue'
    | 'customView'
    | 'cycle'
    | 'document'
    | 'issue'
    | 'issueLabel'
    | 'issueRelation'
    | 'issueReminder'
    | 'team'
    | 'workflowState',
) {
  const calls = prisma[model].findMany.mock.calls as unknown as [{ where: unknown }][];
  return JSON.stringify(calls.map(([args]) => args.where));
}

beforeEach(() => {
  prisma = createMockPrisma();
  holder.prisma = prisma as unknown as Record<string, unknown>;
  everyModelReturns([]);
  prisma.team.findMany.mockImplementation((async (args: { where: { private?: boolean } }) =>
    args.where.private
      ? [{ id: 't-secret', memberships: [], organizationId: 'org-1' }]
      : [{ id: 't-open', key: 'OPEN' }]) as never);
  prisma.teamMemberRole.findMany.mockResolvedValue([
    { team: { organizationId: 'org-1' }, teamId: 't-guest', userId: 'ana' },
  ] as never);
  prisma.organization.findUnique.mockResolvedValue({ id: 'org-1', name: 'Acme' } as never);
  prisma.$queryRaw.mockResolvedValue([{ id: BigInt(4), xactId: '7' }]);
});

describe('GET /api/sync/bootstrap', () => {
  it("narrows every team-scoped query to the caller's scope", async () => {
    const res = await bootstrap(request('/api/sync/bootstrap'));
    expect(res.status).toBe(200);

    const hidden = [
      'team',
      'issue',
      'cycle',
      'workflowState',
      'document',
      'customView',
      'issueLabel',
    ] as const;
    for (const model of hidden) {
      expect(whereOf(model), model).toContain('t-secret');
    }
    for (const model of ['issue', 'customFieldValue', 'issueRelation', 'issueReminder'] as const) {
      expect(whereOf(model), model).toContain('t-guest');
    }
  });

  it.each([
    ['a hidden team', [], 't-secret'],
    ['a team they are a guest of', ['t-guest'], 't-guest'],
  ])('requires both ends of a relation to be visible (%s)', async (_label, guestOf, teamId) => {
    prisma.teamMemberRole.findMany.mockResolvedValue(
      guestOf.map(id => ({
        team: { organizationId: 'org-1' },
        teamId: id,
        userId: 'ana',
      })) as never,
    );
    await bootstrap(request('/api/sync/bootstrap'));
    const [[{ where }]] = prisma.issueRelation.findMany.mock.calls as unknown as [
      [{ where: { issue: unknown; relatedIssue?: unknown } }],
    ];
    expect(JSON.stringify(where.issue)).toContain(teamId);
    expect(JSON.stringify(where.relatedIssue ?? null)).toContain(teamId);
  });

  it('names each line after a model the client knows how to load', async () => {
    everyModelReturns([
      { id: 'x', previousIdentifiers: [], updates: [{ createdAt: new Date(), id: 'pu' }] },
    ]);
    prisma.team.findMany.mockResolvedValue([
      { id: 't', memberships: [{ userId: 'ana' }] },
    ] as never);
    prisma.teamMemberRole.findMany.mockResolvedValue([]);

    const text = await (await bootstrap(request('/api/sync/bootstrap'))).text();
    const lines = text.split('\n').map(l => l.slice(0, l.indexOf('=')));

    expect(lines.at(-1)).toBe('_metadata_');
    const known = [...CACHED_MODELS.keys(), 'Organization', 'Issue', 'CustomFieldValue'];
    expect(known).toEqual(expect.arrayContaining([...new Set(lines.slice(0, -1))]));
    // Fetched separately, so the only cached model the snapshot leaves out.
    expect(known.filter(m => !lines.includes(m))).toEqual(['Favorite']);
  });
});

describe('GET /api/sync/delta', () => {
  const row = (id: number, modelName: string, data: { id: string }) => ({
    action: 'U',
    createdAt: new Date(0),
    data,
    id: BigInt(id),
    modelId: data.id,
    modelName,
    organizationId: 'org-1',
    xactId: '10',
  });

  it('withholds what the caller may not see and still reports the end of the page', async () => {
    prisma.$queryRaw.mockResolvedValue([
      row(1, 'Issue', { id: 'open', teamId: 't-open' } as never),
      row(2, 'Issue', { id: 'secret', teamId: 't-secret', title: 'classified' } as never),
      row(3, 'Notification', { id: 'n', title: 'for bob', userId: 'bob' } as never),
    ]);
    const res = await delta(request('/api/sync/delta?lastSyncId=5-1'));
    const body = await res.json();
    expect(body.actions.map((a: { modelId: string }) => a.modelId)).toEqual(['open']);
    expect(body.nextCursor).toBe('10-3');
    expect(JSON.stringify(body)).not.toContain('classified');
  });

  it('requires a cursor', async () => {
    expect((await delta(request('/api/sync/delta'))).status).toBe(400);
  });
});
