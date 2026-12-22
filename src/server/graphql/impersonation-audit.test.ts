import { ApolloServer } from '@apollo/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { createMockContext, type MockGraphQLContext } from '../../test/context-mock';
import { impersonationAuditPlugin } from './impersonation-audit';

const ADMIN_ID = '44444444-4444-4444-8444-444444444444';

// A real Apollo server, so the hook sees the document and errors Apollo hands it.
const server = new ApolloServer({
  plugins: [impersonationAuditPlugin as never],
  resolvers: {
    Mutation: {
      boom: () => {
        throw new Error('no');
      },
      rename: () => true,
    },
  },
  typeDefs: `
    type Query { ok: Boolean }
    type Mutation { rename(name: String!): Boolean boom: Boolean }
  `,
});

let ctx: MockGraphQLContext;

beforeEach(() => {
  ctx = createMockContext({});
  ctx.prisma.user.findUnique.mockResolvedValue({ displayName: 'Root', id: ADMIN_ID });
});

const run = (query: string) => server.executeOperation({ query }, { contextValue: ctx as never });
const entries = () => [
  ctx.prisma.platformAuditLog.create.mock.calls.map(([a]) => a.data),
  ctx.prisma.auditLogEntry.create.mock.calls.map(([a]) => a.data),
];

it('logs a mutation in both logs, naming both people and no argument', async () => {
  ctx.impersonatorId = ADMIN_ID;
  await run('mutation { ...F } fragment F on Mutation { again: rename(name: "s3cret") }');
  const [platform, workspace] = entries();
  expect(platform).toHaveLength(1);
  expect(platform[0]).toMatchObject({
    action: 'impersonation.action',
    actorId: ADMIN_ID,
    metadata: { operations: ['rename'], orgId: ctx.orgId },
    targetId: ctx.userId,
  });
  expect(workspace).toHaveLength(1);
  expect(workspace[0]).toMatchObject({
    action: 'impersonation.action',
    metadata: { impersonatorId: ADMIN_ID, impersonatorName: 'Root', operations: ['rename'] },
    organizationId: ctx.orgId,
    userId: ctx.userId,
  });
  expect(JSON.stringify(entries())).not.toContain('s3cret');
});

it('marks one that failed', async () => {
  ctx.impersonatorId = ADMIN_ID;
  await run('mutation { boom }');
  expect(entries()[0][0].metadata).toMatchObject({ failed: true });
});

it('leaves queries and ordinary sessions alone', async () => {
  await run('mutation { rename(name: "x") }');
  ctx.impersonatorId = ADMIN_ID;
  await run('{ ok }');
  expect(entries()).toEqual([[], []]);
});

it('is installed on the GraphQL route', async () => {
  const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  expect(readFileSync('src/app/api/graphql/route.ts', 'utf8')).toMatch(
    /plugins: \[[^\]]*impersonationAuditPlugin,/,
  );
});
