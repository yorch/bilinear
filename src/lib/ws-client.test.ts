import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WS_HEARTBEAT_CLIENT_TIMEOUT_MS } from './sync-config';
import { WsClient } from './ws-client';

const { fetchWsTicket } = vi.hoisted(() => ({ fetchWsTicket: vi.fn() }));
vi.mock('@/lib/client-session', () => ({ fetchWsTicket }));

class FakeSocket {
  static all: FakeSocket[] = [];
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  readyState = 0;
  constructor() {
    FakeSocket.all.push(this);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

let client: WsClient;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  fetchWsTicket.mockReset().mockResolvedValue({ ticket: 't', wsUrl: null });
  client = new WsClient('ws://test');
});
afterEach(() => {
  client.disconnect();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('WsClient reconnects', () => {
  it.each([
    [0, 500],
    [1, 1_000],
  ])('after half to all of the backoff (random %s)', async (random, delay) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    client.connect();
    await settle();
    FakeSocket.all[0].close();
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('at once when told to, with the backoff starting over', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    fetchWsTicket.mockRejectedValue(new Error('offline'));
    client.connect();
    await vi.advanceTimersByTimeAsync(20_000); // 1 + 2 + 4 + 8 s; the next is 16 s away
    expect(fetchWsTicket).toHaveBeenCalledTimes(5);

    client.reconnectNow();
    await settle();
    expect(fetchWsTicket).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchWsTicket).toHaveBeenCalledTimes(7);
  });

  it('only when there is no socket and no attempt under way', async () => {
    client.reconnectNow(); // never started
    expect(fetchWsTicket).not.toHaveBeenCalled();

    client.connect();
    client.reconnectNow(); // fetching the ticket
    await settle();
    client.reconnectNow(); // connecting
    FakeSocket.all[0].open();
    client.reconnectNow(); // open
    await settle();
    expect(fetchWsTicket).toHaveBeenCalledTimes(1);

    client.disconnect();
    client.reconnectNow();
    await settle();
    expect(fetchWsTicket).toHaveBeenCalledTimes(1);
  });

  it('with one socket when the old one finishes closing during the new attempt', async () => {
    const statuses: boolean[] = [];
    const received = vi.fn();
    client.onStatusChange(up => statuses.push(up));
    client.onMessage(received);
    client.connect();
    await settle();
    const [old] = FakeSocket.all;
    old.open();
    old.onmessage?.({ data: '{"cmd":"connected"}' });
    // The connection is dead, so closing it only starts the closing handshake.
    const oldClosed = old.onclose;
    old.close = () => {
      old.readyState = 2;
    };
    await vi.advanceTimersByTimeAsync(WS_HEARTBEAT_CLIENT_TIMEOUT_MS);
    expect(old.readyState).toBe(2);

    let answer = (_ticket: object) => {};
    fetchWsTicket.mockReturnValueOnce(
      new Promise(resolve => {
        answer = resolve;
      }),
    );
    client.reconnectNow();
    old.readyState = 3;
    oldClosed?.();
    answer({ ticket: 't2', wsUrl: null });
    await settle();
    expect(FakeSocket.all).toHaveLength(2);
    FakeSocket.all[1].open();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(2);
    expect(statuses).toEqual([true, false]);
    received.mockClear();
    old.onmessage?.({ data: '{"cmd":"resync"}' });
    expect(received).not.toHaveBeenCalled();
  });

  it('with one socket after being stopped and started during an attempt', async () => {
    client.connect();
    client.disconnect();
    client.connect();
    await settle();
    expect(FakeSocket.all).toHaveLength(1);
  });
});
