import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { createConnectionHandler } from './connection-handler';
import { ConnectionManager, MAX_SOCKETS_PER_USER } from './connection-manager';

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: string[] = [];
  close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = 3;
    this.emit('close');
  });
  send(frame: string) {
    this.sent.push(frame);
  }
}

/** A promise the test settles itself. */
function gate<T>() {
  let open: (value: T) => void = () => {};
  const promise = new Promise<T>(resolve => {
    open = resolve;
  });
  return { open: (value: T) => open(value), promise };
}

const sockets: FakeWs[] = [];
type Deps = Parameters<typeof createConnectionHandler>[0];
function setup(overrides: Partial<Deps> = {}) {
  const connections = new ConnectionManager();
  const releaseOrg = vi.fn();
  const handle = createConnectionHandler({
    connections,
    getVisibility: async userId => ({
      guestTeamIds: [],
      hiddenProjectIds: [],
      hiddenTeamIds: [],
      userId,
    }),
    releaseOrg,
    revalidate: async () => undefined,
    subscribeOrg: async () => undefined,
    verifyTicket: async () => ({ orgId: 'org-1', ssoExempt: false, userId: 'ana' }),
    ...overrides,
  });
  const ws = new FakeWs();
  sockets.push(ws);
  return {
    connect: (url = '/?token=t') => handle(ws as unknown as WebSocket, { url }),
    connections,
    releaseOrg,
    ws,
  };
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

afterEach(() => {
  for (const ws of sockets.splice(0)) {
    ws.emit('close'); // stops the heartbeat
  }
});

describe('connection handler', () => {
  it('acknowledges only once the stream is flowing', async () => {
    const stream = gate<void>();
    const { connect, ws } = setup({ subscribeOrg: () => stream.promise });
    const connecting = connect();
    await tick();
    expect(ws.sent).toEqual([]);
    stream.open();
    await connecting;
    expect(JSON.parse(ws.sent[0])).toEqual({ cmd: 'connected', orgId: 'org-1' });
  });

  it.each([true, false])('remembers whether the session satisfies SSO (%s)', async ssoExempt => {
    const { connect, connections } = setup({
      verifyTicket: async () => ({ orgId: 'org-1', ssoExempt, userId: 'ana' }),
    });
    await connect();
    expect(connections.getAll().map(c => c.ssoExempt)).toEqual([ssoExempt]);
  });

  it('survives a socket error while authenticating', async () => {
    const ticket = gate<{ orgId: string; ssoExempt: boolean; userId: string }>();
    const { connect, ws } = setup({ verifyTicket: () => ticket.promise });
    const connecting = connect();
    // An 'error' event nobody listens for is thrown by `emit`.
    expect(() => ws.emit('error', new Error('ECONNRESET'))).not.toThrow();
    ticket.open({ orgId: 'org-1', ssoExempt: false, userId: 'ana' });
    await connecting;
  });

  it.each([
    ['the channel subscription', { subscribeOrg: () => Promise.reject(new Error('redis down')) }],
    ['the session check', { revalidate: () => Promise.reject(new Error('db down')) }],
    ['the scope lookup', { getVisibility: () => Promise.reject(new Error('db down')) }],
  ])('closes the socket, untracked, when %s fails', async (_label, overrides) => {
    const { connect, connections, ws } = setup(overrides);
    await connect();
    expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect(connections.clientCount()).toBe(0);
    expect(ws.sent).toEqual([]);
  });

  it('forgets a socket that closed while subscribing', async () => {
    const stream = gate<void>();
    const { connect, connections, releaseOrg, ws } = setup({ subscribeOrg: () => stream.promise });
    const connecting = connect();
    await tick();
    ws.readyState = 3;
    ws.emit('close');
    stream.open();
    await connecting;
    expect(connections.clientCount()).toBe(0);
    expect(releaseOrg).toHaveBeenCalledWith('org-1');
    expect(ws.sent).toEqual([]);
  });

  it('does not acknowledge a socket whose session was revoked after the ticket', async () => {
    const { connect, connections, ws } = setup({
      revalidate: async client => client.ws.close(4003, 'Session revoked'),
    });
    await connect();
    expect(ws.close).toHaveBeenCalledWith(4003, 'Session revoked');
    expect(ws.sent).toEqual([]);
    expect(connections.clientCount()).toBe(0);
  });

  it('holds the cap for sockets opened at the same time', async () => {
    const scope = gate<Awaited<ReturnType<Deps['getVisibility']>>>();
    const connections = new ConnectionManager();
    const opened = Array.from({ length: MAX_SOCKETS_PER_USER + 3 }, () =>
      setup({ connections, getVisibility: () => scope.promise }),
    );
    const connecting = opened.map(({ connect }) => connect());
    await tick();
    scope.open({ guestTeamIds: [], hiddenProjectIds: [], hiddenTeamIds: [], userId: 'ana' });
    await Promise.all(connecting);
    expect(connections.clientCount()).toBe(MAX_SOCKETS_PER_USER);
    expect(opened.filter(({ ws }) => ws.close.mock.calls[0]?.[0] === 4004)).toHaveLength(3);
  });

  it('refuses a request URL it cannot parse instead of crashing', async () => {
    const { connect, ws } = setup();
    await connect('//[');
    expect(ws.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no token', '/', {}],
    ['a bad token', '/?token=x', { verifyTicket: () => Promise.reject(new Error('bad')) }],
  ])('refuses %s', async (_label, url, overrides) => {
    const { connect, ws } = setup(overrides);
    await connect(url);
    expect(ws.close).toHaveBeenCalledWith(4001, expect.any(String));
  });
});
