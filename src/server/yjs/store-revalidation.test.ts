/**
 * Store-time access enforcement over a real socket: a real Hocuspocus server
 * (the module's own `server` config) and a real `@hocuspocus/provider`
 * client, with a mutable in-memory access model so access can be revoked AFTER
 * the connection is up. What is asserted is persistence — `prisma.*.update`
 * (the write to Postgres) must not run for an edit from a writer who is
 * revoked, a guest, or not in the private team.
 *
 * Each "cannot persist" case is paired with a control in which the identical
 * edit from a still-entitled user IS persisted, so the zero-write assertions
 * cannot pass merely because nothing is ever stored.
 */
import { createRequire } from 'node:module';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const DOC_ID = '00000000-0000-0000-0000-00000000d0c1';
const ISSUE_ID = '00000000-0000-0000-0000-00000000a0a1';

const state = vi.hoisted(() => ({
  active: new Set<string>(),
  /** Set: the document hangs off this project instead of a team. */
  documentProjectId: null as string | null,
  issue: { assigneeId: null as string | null, creatorId: null as string | null },
  /** Members of the project, whose only team is the private one. */
  projectMembers: new Set<string>(),
  roles: {} as Record<string, string>,
  // Decoded text of every persisted state, to assert WHAT was stored.
  stored: [] as Uint8Array[],
  // userId -> in the (private) team
  teamMembers: new Set<string>(),
  writes: [] as string[],
}));

const log = vi.hoisted(() => ({ debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock('@/server/lib/logger', () => ({ childLogger: () => log, logger: log }));
vi.mock('@/server/lib/jwt', () => ({
  verifyWsTicket: async (t: string) => ({
    orgId: '00000000-0000-0000-0000-0000000000f0',
    userId: t,
  }),
}));
vi.mock('@/server/lib/prisma', () => ({
  prisma: {
    document: {
      findFirst: async () => ({
        contentState: null,
        id: '00000000-0000-0000-0000-00000000d0c1',
        projectId: state.documentProjectId,
        teamId: state.documentProjectId ? null : '00000000-0000-0000-0000-0000000000aa',
      }),
      findUnique: async () => ({ content: null }),
      update: async ({ data }: { data: { contentState: Uint8Array } }) => {
        state.stored.push(data.contentState);
        state.writes.push('document');
      },
    },
    issue: {
      findFirst: async () => ({
        ...state.issue,
        descriptionState: null,
        id: '00000000-0000-0000-0000-00000000a0a1',
        teamId: '00000000-0000-0000-0000-0000000000aa',
      }),
      findUnique: async () => ({ description: null }),
      update: async () => {
        state.writes.push('issue');
      },
    },
    organization: { findUnique: async () => ({ archivedAt: null, suspendedAt: null }) },
    organizationMember: { findUnique: async () => ({ role: 'member' }) },
    project: {
      findMany: async () => [
        {
          id: 'p-1',
          leadId: null,
          members: [...state.projectMembers].map(userId => ({ userId })),
          organizationId: '00000000-0000-0000-0000-0000000000f0',
          teams: [{ teamId: '00000000-0000-0000-0000-0000000000aa' }],
        },
      ],
    },
    team: {
      findMany: async () => [
        {
          id: '00000000-0000-0000-0000-0000000000aa',
          memberships: [...state.teamMembers].map(userId => ({ userId })),
          organizationId: '00000000-0000-0000-0000-0000000000f0',
        },
      ],
    },
    teamMemberRole: {
      findMany: async () => [],
      findUnique: async ({ where }: { where: { teamId_userId: { userId: string } } }) => {
        const role = state.roles[where.teamId_userId.userId];
        return role ? { role } : null;
      },
    },
    teamMembership: {
      findUnique: async ({ where }: { where: { teamId_userId: { userId: string } } }) =>
        state.teamMembers.has(where.teamId_userId.userId)
          ? { team: { organizationId: '00000000-0000-0000-0000-0000000000f0' } }
          : null,
    },
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => ({
        active: state.active.has(where.id),
      }),
    },
  },
}));

const require = createRequire(import.meta.url);
const WebSocket = require('ws');
const Y = require('yjs');
const { HocuspocusProvider, HocuspocusProviderWebsocket } = require('@hocuspocus/provider');

import { LARGE_COLLAB_STATE_BYTES, MAX_COLLAB_FRAME_BYTES } from '@/server/lib/limits';
import { unpackState } from './collab-state';
import { server } from './server';

const PORT = 18235;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function connect(docName: string, userId: string) {
  const doc = new Y.Doc() as import('yjs').Doc;
  const ws = new HocuspocusProviderWebsocket({
    url: `ws://127.0.0.1:${PORT}`,
    WebSocketPolyfill: WebSocket,
  });
  const provider = new HocuspocusProvider({
    document: doc,
    name: docName,
    token: userId,
    websocketProvider: ws,
  });
  provider.attach();
  let failed = false;
  provider.on('authenticationFailed', () => {
    failed = true;
  });
  const synced = new Promise<void>(res => provider.on('synced', () => res()));
  return {
    authFailed: () => failed,
    close: () => {
      provider.destroy();
      ws.destroy();
    },
    doc,
    synced,
  };
}

/** Edit, then force the debounced store to run and let it settle. */
async function editAndFlush(c: ReturnType<typeof connect>, text: string) {
  c.doc.getText('t').insert(0, text);
  await sleep(300); // let the update reach the server
  server.hocuspocus.flushPendingStores();
  await sleep(500);
}

function storedText(): string {
  const d = new Y.Doc() as import('yjs').Doc;
  for (const bytes of state.stored) {
    Y.applyUpdate(d, unpackState(bytes).update);
  }
  return d.getText('t').toString();
}

/** Run the store hook for a document no edit was recorded for. */
function storeDirectly(doc: import('yjs').Doc, userId: string) {
  const document = Object.assign(doc, { getConnections: () => [], getConnectionsCount: () => 0 });
  return server.configuration.onStoreDocument?.({
    document,
    documentName: `document:${DOC_ID}`,
    lastContext: { orgId: '00000000-0000-0000-0000-0000000000f0', userId },
  } as never);
}

describe('yjs store-time access revalidation', () => {
  beforeAll(async () => {
    await server.listen(PORT);
  });
  afterAll(async () => {
    await server.destroy();
  });
  beforeEach(async () => {
    log.warn.mockClear();
    state.writes.length = 0;
    state.stored.length = 0;
    state.active = new Set(['member', 'guest', 'outsider']);
    state.teamMembers = new Set(['member', 'guest']);
    state.roles = { guest: 'guest', member: 'member' };
    state.issue = { assigneeId: null, creatorId: 'member' };
    state.documentProjectId = null;
    state.projectMembers = new Set();
    // Let the previous test's rooms unload.
    await sleep(200);
  });

  it('control: an entitled member edit IS persisted', async () => {
    const m = connect(`document:${DOC_ID}`, 'member');
    await m.synced;
    await editAndFlush(m, 'hello');
    expect(state.writes).toContain('document');
    m.close();
  });

  it('does not persist an edit from a member removed from the team after connecting', async () => {
    const m = connect(`document:${DOC_ID}`, 'member');
    await m.synced;
    state.teamMembers.delete('member'); // removed from the private team
    await editAndFlush(m, 'late edit');
    expect(state.writes).toEqual([]);
    m.close();
  });

  it('does not persist an edit from a user deactivated after connecting', async () => {
    const m = connect(`document:${DOC_ID}`, 'member');
    await m.synced;
    state.active.delete('member');
    await editAndFlush(m, 'late edit');
    expect(state.writes).toEqual([]);
    m.close();
  });

  it('never persists a guest edit on a team document (read-only connection)', async () => {
    const g = connect(`document:${DOC_ID}`, 'guest');
    await g.synced;
    await editAndFlush(g, 'guest edit');
    expect(state.writes).toEqual([]);
    g.close();
  });

  it('does not persist an issue edit once a guest loses creator/assignee access', async () => {
    state.issue = { assigneeId: null, creatorId: 'guest' }; // their own issue: allowed in
    const g = connect(`issue:${ISSUE_ID}`, 'guest');
    await g.synced;
    state.issue = { assigneeId: null, creatorId: 'member' }; // reassigned away
    await editAndFlush(g, 'late edit');
    expect(state.writes).toEqual([]);
    g.close();
  });

  it('rejects a non-member of the private team at connect, so nothing is persisted', async () => {
    const o = connect(`document:${DOC_ID}`, 'outsider');
    await sleep(800);
    expect(o.authFailed()).toBe(true);
    o.doc.getText('t').insert(0, 'x');
    await editAndFlush(o, 'x');
    expect(state.writes).toEqual([]);
    o.close();
  });

  it('rejects someone who cannot see the project the document hangs off', async () => {
    state.documentProjectId = 'p-1';
    const o = connect(`document:${DOC_ID}`, 'outsider');
    await sleep(800);
    expect(o.authFailed()).toBe(true);
    o.close();
  });

  it('stops persisting for a project member once they are taken off the project', async () => {
    state.documentProjectId = 'p-1';
    state.projectMembers = new Set(['outsider']);
    const o = connect(`document:${DOC_ID}`, 'outsider');
    await o.synced;
    await editAndFlush(o, 'as a member');
    expect(state.writes).toEqual(['document']);
    state.projectMembers.clear();
    await editAndFlush(o, 'late edit');
    expect(state.writes).toEqual(['document']);
    o.close();
  });

  it('control: a member who stays a member keeps persisting after the same flow', async () => {
    const m = connect(`document:${DOC_ID}`, 'member');
    await m.synced;
    state.roles.member = 'member'; // unchanged
    await editAndFlush(m, 'still fine');
    expect(state.writes).toContain('document');
    m.close();
  });

  it('does not persist an edit from a member demoted to guest after syncing', async () => {
    const m = connect(`document:${DOC_ID}`, 'member');
    await m.synced;
    state.roles.member = 'guest'; // demoted while the socket is open
    await editAndFlush(m, 'demoted edit');
    expect(state.writes).toEqual([]);
    m.close();
  });

  it('two writers: a revoked user edit is not persisted via an entitled peer store', async () => {
    const a = connect(`document:${DOC_ID}`, 'member');
    const b = connect(`document:${DOC_ID}`, 'member2');
    state.active.add('member2');
    state.teamMembers.add('member2');
    state.roles.member2 = 'member';
    await Promise.all([a.synced, b.synced]);
    state.teamMembers.delete('member'); // A revoked after connecting
    a.doc.getText('t').insert(0, 'REVOKED');
    await sleep(200);
    b.doc.getText('t').insert(0, 'ok'); // entitled peer is the last writer
    await sleep(300);
    server.hocuspocus.flushPendingStores();
    await sleep(500);
    expect(state.writes).toEqual([]);
    expect(storedText()).not.toContain('REVOKED');
    a.close();
    b.close();
  });

  it('two writers control: both entitled, both edits persisted', async () => {
    const a = connect(`document:${DOC_ID}`, 'member');
    const b = connect(`document:${DOC_ID}`, 'member2');
    state.active.add('member2');
    state.teamMembers.add('member2');
    state.roles.member2 = 'member';
    await Promise.all([a.synced, b.synced]);
    a.doc.getText('t').insert(0, 'alpha');
    await sleep(200);
    b.doc.getText('t').insert(0, 'beta');
    await sleep(300);
    server.hocuspocus.flushPendingStores();
    await sleep(500);
    expect(storedText()).toContain('alpha');
    expect(storedText()).toContain('beta');
    a.close();
    b.close();
  });

  it.each([
    ['persists', 'member', ['document']],
    ['refuses', 'revoked', []],
  ])('%s a store whose only known writer is its last one (%s)', async (_label, userId, writes) => {
    await storeDirectly(new Y.Doc(), userId);
    expect(state.writes).toEqual(writes);
  });

  it('logs a state that has grown unusually large, and still stores it', async () => {
    const doc = new Y.Doc();
    await storeDirectly(doc, 'member');
    expect(log.warn).not.toHaveBeenCalled();
    doc.getText('t').insert(0, 'x'.repeat(LARGE_COLLAB_STATE_BYTES));
    await storeDirectly(doc, 'member');
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(state.writes).toEqual(['document', 'document']);
  });

  it.each([
    ['closes', MAX_COLLAB_FRAME_BYTES + 1, 1009],
    ['reads', MAX_COLLAB_FRAME_BYTES, null],
  ])('%s a socket that sends %i bytes before signing in', async (_label, bytes, code) => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const closed = new Promise<number>(resolve => socket.on('close', resolve));
    await new Promise(resolve => socket.on('open', resolve));
    socket.send(Buffer.alloc(bytes));
    const result = await Promise.race([closed, sleep(1_500).then(() => null)]);
    // A frame that is read is still not a valid message.
    expect(result === 1009 ? 1009 : null).toBe(code);
    socket.terminate();
  });

  it('per-message gate: a revoked user update is rejected before it reaches peers', async () => {
    const a = connect(`document:${DOC_ID}`, 'member');
    const b = connect(`document:${DOC_ID}`, 'member2');
    state.active.add('member2');
    state.teamMembers.add('member2');
    state.roles.member2 = 'member';
    await Promise.all([a.synced, b.synced]);
    state.teamMembers.delete('member');
    // Step past the 10s per-connection cache so the next message re-checks.
    const real = Date.now;
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + 11_000);
    try {
      a.doc.getText('t').insert(0, 'REVOKED');
      await sleep(400);
      expect(b.doc.getText('t').toString()).not.toContain('REVOKED');
      b.doc.getText('t').insert(0, 'ok');
      await sleep(300);
      server.hocuspocus.flushPendingStores();
      await sleep(500);
    } finally {
      spy.mockRestore();
    }
    expect(state.writes).toContain('document');
    expect(storedText()).toContain('ok');
    expect(storedText()).not.toContain('REVOKED');
    a.close();
    b.close();
  });
});
