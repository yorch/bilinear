import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockPrismaClient } from '@/test/prisma-mock';

const h = vi.hoisted(() => ({ prisma: {} as Record<string, unknown> }));
vi.mock('@/server/lib/prisma', () => ({
  prisma: new Proxy({}, { get: (_t, prop) => h.prisma[prop as string] }),
}));
vi.mock('@/server/lib/redis', () => ({ redis: { publish: vi.fn().mockResolvedValue(1) } }));

import { TEST_ORG, TEST_TEAM, TEST_USER, TEST_USER_2 } from '@/test/fixtures';
import { createMockPrisma } from '@/test/prisma-mock';
import { mockSyncActionInserts, readSyncActionInserts } from '@/test/sync-action-mock';
import * as unknownPath from './[...rest]/route';
import * as group from './Groups/[id]/route';
import * as groups from './Groups/route';
import * as resourceTypes from './ResourceTypes/route';
import * as schemas from './Schemas/route';
import * as config from './ServiceProviderConfig/route';
import * as user from './Users/[id]/route';
import * as users from './Users/route';

const FOREIGN_ID = '00000000-0000-0000-0000-0000000000ff';
const BASE = 'http://localhost/api/scim/v2';

let prisma: MockPrismaClient;

function req(method: string, path = '', body?: unknown, auth: string | null = 'Bearer tok') {
  return new NextRequest(`${BASE}${path}`, {
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: auth ? { authorization: auth } : {},
    method,
  });
}
const withId = (id: string) => ({ params: Promise.resolve({ id }) });
/** Next hands a route without a dynamic segment `params: undefined`, not an empty object. */
const noId = { params: undefined };
const patch = (...Operations: unknown[]) => req('PATCH', '', { Operations });
/** [action, model, modelId] of every SyncAction written. */
const actions = () =>
  readSyncActionInserts(prisma).map(a => [a.action, a.modelName, a.modelId] as unknown[]);

/** [action, metadata] of every audit entry written. */
const audited = () =>
  prisma.auditLogEntry.create.mock.calls.map(([{ data }]) => {
    expect(data).toMatchObject({ organizationId: TEST_ORG.id, userId: null });
    return [data.action, data.metadata] as unknown[];
  });

beforeEach(() => {
  prisma = createMockPrisma();
  h.prisma = prisma as never;
  mockSyncActionInserts(prisma);
  prisma.scimToken.findFirst.mockResolvedValue({ id: 'tok-1', organizationId: TEST_ORG.id });
  prisma.scimToken.update.mockResolvedValue({});
});

describe('authentication and scoping', () => {
  const routes: [string, () => Promise<Response>][] = [
    ['GET /Users', () => users.GET(req('GET', '', undefined, auth), noId)],
    ['POST /Users', () => users.POST(req('POST', '', {}, auth), noId)],
    ['GET /Users/:id', () => user.GET(req('GET', '', undefined, auth), withId(TEST_USER.id))],
    ['PUT /Users/:id', () => user.PUT(req('PUT', '', {}, auth), withId(TEST_USER.id))],
    ['PATCH /Users/:id', () => user.PATCH(req('PATCH', '', {}, auth), withId(TEST_USER.id))],
    [
      'DELETE /Users/:id',
      () => user.DELETE(req('DELETE', '', undefined, auth), withId(TEST_USER.id)),
    ],
    ['GET /Groups', () => groups.GET(req('GET', '', undefined, auth), noId)],
    ['POST /Groups', () => groups.POST(req('POST', '', {}, auth), noId)],
    ['GET /Groups/:id', () => group.GET(req('GET', '', undefined, auth), withId(TEST_TEAM.id))],
    ['PUT /Groups/:id', () => group.PUT(req('PUT', '', {}, auth), withId(TEST_TEAM.id))],
    ['PATCH /Groups/:id', () => group.PATCH(req('PATCH', '', {}, auth), withId(TEST_TEAM.id))],
    [
      'DELETE /Groups/:id',
      () => group.DELETE(req('DELETE', '', undefined, auth), withId(TEST_TEAM.id)),
    ],
  ];
  let auth: string | null = null;

  it.each(routes)('%s refuses a missing and an unknown token', async (_name, call) => {
    auth = null;
    expect((await call()).status).toBe(401);
    auth = 'Bearer nope';
    prisma.scimToken.findFirst.mockResolvedValue(null);
    expect((await call()).status).toBe(401);
  });

  it('answers 404 for a user of another org and writes nothing', async () => {
    prisma.organizationMember.findUnique.mockResolvedValue(null);
    const bodies = { Operations: [{ op: 'replace', path: 'active', value: false }] };
    const responses = [
      await user.GET(req('GET'), withId(FOREIGN_ID)),
      await user.PUT(req('PUT', '', { name: { formatted: 'x' } }), withId(FOREIGN_ID)),
      await user.PATCH(req('PATCH', '', bodies), withId(FOREIGN_ID)),
    ];
    expect(responses.map(r => r.status)).toEqual([404, 404, 404]);
    // DELETE is idempotent, so "not a member" is already the requested state.
    expect((await user.DELETE(req('DELETE'), withId(FOREIGN_ID))).status).toBe(204);
    expect(prisma.organizationMember.findUnique).toHaveBeenLastCalledWith({
      where: { organizationId_userId: { organizationId: TEST_ORG.id, userId: FOREIGN_ID } },
    });
    expect(prisma.organizationMember.delete).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('answers 404 for a team of another org and writes nothing', async () => {
    prisma.team.findFirst.mockResolvedValue(null);
    const responses = [
      await group.GET(req('GET'), withId(FOREIGN_ID)),
      await group.PUT(req('PUT', '', { displayName: 'x' }), withId(FOREIGN_ID)),
      await group.PATCH(patch({ op: 'remove', path: 'members' }), withId(FOREIGN_ID)),
      await group.DELETE(req('DELETE'), withId(FOREIGN_ID)),
    ];
    expect(responses.map(r => r.status)).toEqual([404, 404, 404, 404]);
    for (const [args] of prisma.team.findFirst.mock.calls) {
      expect(args.where).toEqual({
        archivedAt: null,
        id: FOREIGN_ID,
        organizationId: TEST_ORG.id,
      });
    }
    expect(actions()).toEqual([]);
  });

  it('answers 404 for an id Postgres could not cast, without a query', async () => {
    expect((await user.GET(req('GET'), withId('abc'))).status).toBe(404);
    expect((await group.DELETE(req('DELETE'), withId('abc'))).status).toBe(404);
    expect(prisma.organizationMember.findUnique).not.toHaveBeenCalled();
    expect(prisma.team.findFirst).not.toHaveBeenCalled();
  });
});

describe('Users', () => {
  const MEMBERSHIP = {
    id: 'mem-1',
    organizationId: TEST_ORG.id,
    role: 'member',
    userId: TEST_USER.id,
  };
  /** Whether the user is in this org / which orgs they are in. */
  function givenMember(orgIds: string[] = [TEST_ORG.id]) {
    let inOrg = orgIds.includes(TEST_ORG.id);
    prisma.organizationMember.findUnique.mockImplementation(async () =>
      inOrg ? MEMBERSHIP : null,
    );
    prisma.organizationMember.create.mockImplementation(async () => {
      inOrg = true;
      return MEMBERSHIP;
    });
    prisma.organizationMember.delete.mockImplementation(async () => {
      inOrg = false;
      return MEMBERSHIP;
    });
    prisma.organizationMember.findMany.mockImplementation(async () =>
      [
        ...new Set([...orgIds.filter(id => id !== TEST_ORG.id), ...(inOrg ? [TEST_ORG.id] : [])]),
      ].map(organizationId => ({ organizationId })),
    );
    prisma.user.findUnique.mockImplementation(async () => ({
      ...TEST_USER,
      orgMemberships: inOrg ? [{ id: 'mem-1' }] : [],
    }));
    prisma.user.upsert.mockResolvedValue({ id: TEST_USER.id });
    prisma.user.count.mockResolvedValue(5);
    prisma.user.update.mockImplementation(async ({ data }) => ({ ...TEST_USER, ...data }));
  }

  it('never renames an account that also belongs to another org', async () => {
    const rename = { name: { formatted: 'Hacked' } };
    givenMember(['other-org']);
    const posted = await users.POST(
      req('POST', '', { userName: TEST_USER.email, ...rename }),
      noId,
    );
    expect(posted.status).toBe(201);
    expect(prisma.user.upsert.mock.calls[0][0].update).toEqual({});
    await user.PUT(req('PUT', '', rename), withId(TEST_USER.id));
    await user.PATCH(
      patch({ op: 'replace', path: 'name.formatted', value: 'Hacked' }),
      withId(TEST_USER.id),
    );
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('renames a member of this org only, initials included, and announces it', async () => {
    givenMember();
    const res = await user.PUT(
      req('PUT', '', { name: { formatted: 'Ada Lovelace' } }),
      withId(TEST_USER.id),
    );
    expect(res.status).toBe(200);
    expect(prisma.user.update).toHaveBeenCalledWith({
      data: { displayName: 'Ada Lovelace', initials: 'AL', name: 'Ada Lovelace' },
      where: { id: TEST_USER.id },
    });
    expect(actions()).toEqual([['U', 'User', TEST_USER.id]]);
  });

  it.each([
    ['PUT', () => user.PUT(req('PUT', '', { active: 'False' }), withId(TEST_USER.id))],
    [
      'PATCH with a path',
      () =>
        user.PATCH(patch({ op: 'Replace', path: 'active', value: 'False' }), withId(TEST_USER.id)),
    ],
    [
      'PATCH without a path',
      () => user.PATCH(patch({ op: 'replace', value: { active: 'false' } }), withId(TEST_USER.id)),
    ],
    [
      'PATCH with a URN path',
      () =>
        user.PATCH(
          patch({
            op: 'replace',
            path: 'urn:ietf:params:scim:schemas:core:2.0:User:active',
            value: false,
          }),
          withId(TEST_USER.id),
        ),
    ],
  ])('deprovisions on %s and reports the user inactive', async (_name, call) => {
    givenMember();
    const res = await call();
    expect(prisma.organizationMember.delete).toHaveBeenCalledTimes(1);
    expect(await res.json()).toMatchObject({ active: false });
    expect(actions()).toEqual([['D', 'OrganizationMember', 'mem-1']]);
  });

  it('re-admits a deprovisioned user by id', async () => {
    givenMember([]);
    const res = await user.PATCH(
      patch({ op: 'replace', path: 'active', value: 'True' }),
      withId(TEST_USER.id),
    );
    expect(await res.json()).toMatchObject({ active: true });
    expect(prisma.organizationMember.create).toHaveBeenCalledTimes(1);
  });

  it('records who was added, renamed and removed', async () => {
    givenMember([]);
    prisma.user.findMany.mockResolvedValue([{ displayName: 'Ada', email: 'ada@x.io' }]);
    const set = (path: string, value: unknown) =>
      user.PATCH(patch({ op: 'replace', path, value }), withId(TEST_USER.id));
    await set('active', true);
    await set('active', true);
    await set('displayName', 'Ada Lovelace');
    await set('active', false);
    await set('active', false);
    const name = 'Ada <ada@x.io>';
    expect(audited()).toEqual([
      ['scim.user_provisioned', { name }],
      ['scim.user_updated', { name }],
      ['scim.user_deprovisioned', { name }],
    ]);
  });

  it.each([
    ['PUT', () => user.PUT(req('PUT', '', { displayName: 'Ada L' }), withId(TEST_USER.id))],
    [
      'PATCH',
      () =>
        user.PATCH(
          patch({ op: 'replace', path: 'displayName', value: 'Ada L' }),
          withId(TEST_USER.id),
        ),
    ],
  ])('takes the name from displayName on %s', async (_name, call) => {
    givenMember();
    await call();
    expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ name: 'Ada L' });
  });

  it('reports someone it deprovisioned as inactive, and only them', async () => {
    givenMember([]);
    const deactivate = { op: 'replace', path: 'active', value: false };
    const call = async () => [
      await user.GET(req('GET'), withId(TEST_USER.id)),
      await user.PATCH(patch(deactivate), withId(TEST_USER.id)),
    ];
    prisma.auditLogEntry.findFirst.mockResolvedValue(null);
    expect((await call()).map(r => r.status)).toEqual([404, 404]);

    prisma.auditLogEntry.findFirst.mockResolvedValue({ id: 'log-1' });
    for (const res of await call()) {
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ active: false, id: TEST_USER.id });
    }
    expect(prisma.auditLogEntry.findFirst.mock.calls[0][0].where).toMatchObject({
      organizationId: TEST_ORG.id,
      resourceId: TEST_USER.id,
    });
  });

  it('refuses an unreadable active instead of ignoring it', async () => {
    givenMember();
    const put = await user.PUT(req('PUT', '', { active: 'nope' }), withId(TEST_USER.id));
    const patched = await user.PATCH(
      patch({ op: 'replace', path: 'active', value: 0 }),
      withId(TEST_USER.id),
    );
    expect([put.status, patched.status]).toEqual([400, 400]);
    expect(prisma.organizationMember.delete).not.toHaveBeenCalled();
  });

  it('does not admit someone provisioned as inactive', async () => {
    givenMember([]);
    const res = await users.POST(
      req('POST', '', { active: 'False', userName: 'new@example.com' }),
      noId,
    );
    expect(await res.json()).toMatchObject({ active: false });
    expect(prisma.organizationMember.create).not.toHaveBeenCalled();
  });

  it('tells a workspace nothing stored about an account it has never managed', async () => {
    givenMember([]);
    prisma.auditLogEntry.findFirst.mockResolvedValue(null);
    const res = await users.POST(
      req('POST', '', { active: false, userName: 'Victim@Example.com' }),
      noId,
    );
    expect(res.status).toBe(201);
    // Only what was submitted, plus the id: no stored name, no timestamps.
    expect(await res.json()).toEqual({
      active: false,
      displayName: 'victim@example.com',
      emails: [{ primary: true, value: 'victim@example.com' }],
      id: TEST_USER.id,
      meta: { resourceType: 'User' },
      name: { formatted: 'victim@example.com' },
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
      userName: 'victim@example.com',
    });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    // On the record, under an action that does not make them "managed".
    expect(audited()).toEqual([['scim.user_staged', { name: 'victim@example.com' }]]);
    expect(prisma.auditLogEntry.create.mock.calls[0][0].data.resourceId).toBe(TEST_USER.id);
    expect(prisma.auditLogEntry.findFirst.mock.calls[0][0].where.action.in).not.toContain(
      'scim.user_staged',
    );
  });

  it('still shows the stored user to the directory that deprovisioned them', async () => {
    givenMember([]);
    prisma.auditLogEntry.findFirst.mockResolvedValue({ id: 'log-1' });
    const res = await users.POST(
      req('POST', '', { active: false, userName: TEST_USER.email }),
      noId,
    );
    expect(res.status).toBe(201);
    expect((await res.json()).meta.created).toBe(TEST_USER.createdAt.toISOString());
    expect(audited()).toEqual([]);
  });

  it('refuses a body over the cap with a SCIM 413', async () => {
    givenMember();
    const res = await users.POST(
      req('POST', '', { padding: 'x'.repeat(1024 * 1024), userName: 'a@example.com' }),
      noId,
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ status: '413' });
    expect(prisma.user.upsert).not.toHaveBeenCalled();
  });

  it('looks userName up lower-cased and survives non-numeric paging', async () => {
    prisma.organizationMember.findMany.mockResolvedValue([]);
    prisma.organizationMember.count.mockResolvedValue(0);
    const query = `?startIndex=abc&count=x&filter=${encodeURIComponent('userName eq "Ada@Example.com"')}`;
    expect((await users.GET(req('GET', query), noId)).status).toBe(200);
    expect(prisma.organizationMember.findMany.mock.calls[0][0]).toMatchObject({
      skip: 0,
      take: 100,
      where: { organizationId: TEST_ORG.id, user: { email: 'ada@example.com' } },
    });
  });

  it('refuses a filter it cannot apply', async () => {
    const res = await users.GET(
      req('GET', `?filter=${encodeURIComponent('externalId eq "1"')}`),
      noId,
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ scimType: 'invalidFilter' });
  });
});

describe('Groups', () => {
  const now = new Date();
  const row = { ...TEST_TEAM, createdAt: now, memberships: [], updatedAt: now };

  /** A team holding `userIds`, whose members are all of `orgUsers`. */
  function givenTeam(userIds: string[], orgUsers: { role?: string; userId: string }[] = []) {
    prisma.team.findFirst.mockResolvedValue(row);
    prisma.teamMembership.findMany.mockImplementation(async ({ where }) =>
      userIds
        .filter(id => !where.userId?.in || where.userId.in.includes(id))
        .filter(id => !where.userId?.notIn?.includes(id))
        .map(userId => ({ id: `tm-${userId}`, userId })),
    );
    prisma.organizationMember.findMany.mockImplementation(async ({ where }) =>
      orgUsers.filter(m => where.userId.in.includes(m.userId)).map(m => ({ role: 'member', ...m })),
    );
    prisma.teamMemberRole.findMany.mockResolvedValue([]);
    prisma.teamMembership.create.mockImplementation(async ({ data }) => ({
      id: `tm-${data.userId}`,
      ...data,
    }));
    prisma.teamMembership.delete.mockResolvedValue({});
  }
  const added = (id: string) => ['I', 'TeamMembership', `tm-${id}`];
  const removed = (id: string) => ['D', 'TeamMembership', `tm-${id}`];
  const patchTeam = (...ops: unknown[]) => group.PATCH(patch(...ops), withId(TEST_TEAM.id));

  it('creates a usable team: workflow states, a free A-Z key, everything announced', async () => {
    givenTeam([]);
    prisma.team.findMany.mockResolvedValue([{ key: 'ENGINEERIN' }, { key: 'ENGINEERIA' }]);
    prisma.team.create.mockResolvedValue(row);
    prisma.team.findUnique.mockResolvedValue(row);
    prisma.workflowState.create.mockImplementation(async ({ data }) => ({
      id: `ws-${data.name}`,
      ...data,
    }));

    const res = await groups.POST(req('POST', '', { displayName: 'Engineering' }), noId);

    expect(res.status).toBe(201);
    expect(prisma.team.create.mock.calls[0][0].data).toMatchObject({
      key: 'ENGINEERIB',
      name: 'Engineering',
      organizationId: TEST_ORG.id,
    });
    expect(prisma.teamMembership.create).not.toHaveBeenCalled();
    const written = actions();
    expect(written.filter(a => a[1] === 'WorkflowState')).toHaveLength(5);
    expect(written.at(-1)).toEqual(['I', 'Team', TEST_TEAM.id]);
  });

  it('adds only members of this org, and an org guest as a team guest', async () => {
    givenTeam([], [{ role: 'guest', userId: TEST_USER.id }]);
    await patchTeam({
      op: 'add',
      path: 'members',
      value: [{ value: TEST_USER.id }, { value: FOREIGN_ID }, { value: 'not-a-uuid' }],
    });
    expect(actions()).toEqual([added(TEST_USER.id)]);
    expect(prisma.teamMemberRole.upsert.mock.calls[0][0].create).toMatchObject({ role: 'guest' });
  });

  it.each([
    ['replace members', { op: 'replace', path: 'members', value: [{ value: TEST_USER_2.id }] }],
    ['a path-less replace', { op: 'replace', value: { members: [{ value: TEST_USER_2.id }] } }],
  ])('%s makes the roster exactly the given list', async (_name, op) => {
    givenTeam([TEST_USER.id], [{ userId: TEST_USER.id }, { userId: TEST_USER_2.id }]);
    expect((await patchTeam(op)).status).toBe(200);
    expect(actions()).toEqual([removed(TEST_USER.id), added(TEST_USER_2.id)]);
  });

  it('records which people joined and left, and nothing for a no-op', async () => {
    givenTeam([TEST_USER.id], [{ userId: TEST_USER.id }, { userId: TEST_USER_2.id }]);
    prisma.user.findMany.mockImplementation(async ({ where }) =>
      where.id.in.map((id: string) => ({ displayName: id, email: 'x' })),
    );
    const replaceWith = (...ids: string[]) =>
      patchTeam({ op: 'replace', path: 'members', value: ids.map(value => ({ value })) });
    await replaceWith(TEST_USER.id);
    expect(audited()).toEqual([]);
    await replaceWith(TEST_USER_2.id);
    expect(audited()).toEqual([
      ['scim.group_updated', { removed: [`${TEST_USER.id} <x>`] }],
      ['scim.group_updated', { added: [`${TEST_USER_2.id} <x>`] }],
    ]);
  });

  it('empties the team on remove members without a value', async () => {
    givenTeam([TEST_USER.id, TEST_USER_2.id]);
    await patchTeam({ op: 'remove', path: 'members' });
    expect(actions()).toEqual([removed(TEST_USER.id), removed(TEST_USER_2.id)]);
  });

  it('removes by value filter, naming the user in the SyncAction', async () => {
    givenTeam([TEST_USER.id, TEST_USER_2.id]);
    await patchTeam({ op: 'remove', path: `members[value eq "${TEST_USER.id}"]` });
    expect(readSyncActionInserts(prisma).map(a => a.data)).toEqual([
      { id: `tm-${TEST_USER.id}`, teamId: TEST_TEAM.id, userId: TEST_USER.id },
    ]);
  });

  it('refuses an operation it cannot apply before writing any of them', async () => {
    givenTeam([TEST_USER.id]);
    const res = await patchTeam(
      { op: 'remove', path: 'members' },
      { op: 'replace', path: 'owners', value: [] },
    );
    expect(res.status).toBe(400);
    expect(actions()).toEqual([]);
  });

  it('refuses a malformed member list rather than emptying the team', async () => {
    givenTeam([TEST_USER.id]);
    const res = await group.PUT(req('PUT', '', { members: 'everyone' }), withId(TEST_TEAM.id));
    expect(res.status).toBe(400);
    expect(actions()).toEqual([]);
  });

  it('archives the issues along with the team', async () => {
    givenTeam([]);
    prisma.team.update.mockResolvedValue(row);
    expect((await group.DELETE(req('DELETE'), withId(TEST_TEAM.id))).status).toBe(204);
    expect(prisma.issue.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { archivedAt: null, teamId: TEST_TEAM.id } }),
    );
    expect(actions()).toEqual([['D', 'Team', TEST_TEAM.id]]);
    expect(audited()).toEqual([['scim.group_deleted', { name: TEST_TEAM.displayName }]]);
  });

  it('applies a displayName filter and refuses others', async () => {
    prisma.team.findMany.mockResolvedValue([]);
    prisma.team.count.mockResolvedValue(0);
    const get = (filter: string) =>
      groups.GET(req('GET', `?filter=${encodeURIComponent(filter)}`), noId);
    expect((await get('displayName eq "R&D \\"X\\""')).status).toBe(200);
    expect(prisma.team.findMany.mock.calls[0][0].where).toMatchObject({ displayName: 'R&D "X"' });
    expect((await get('displayName co "R"')).status).toBe(400);
  });
});

describe('discovery', () => {
  it('describes the service as SCIM JSON', async () => {
    const provider = await (await config.GET(req('GET'), noId)).json();
    expect(provider).toMatchObject({ filter: { supported: true }, patch: { supported: true } });
    const types = await (await resourceTypes.GET(req('GET'), noId)).json();
    const schemaList = await (await schemas.GET(req('GET'), noId)).json();
    expect(types.Resources.map((r: { schema: string }) => r.schema)).toEqual(
      schemaList.Resources.map((r: { id: string }) => r.id),
    );
  });

  it('answers any other path with a SCIM 404 instead of a page', async () => {
    const res = await unknownPath.GET(req('GET', '/Bulk'), {
      params: Promise.resolve({ rest: ['Bulk'] }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'],
    });
  });
});
