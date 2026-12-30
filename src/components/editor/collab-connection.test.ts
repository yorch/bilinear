import { afterEach, expect, it, vi } from 'vitest';
import { SESSION_REQUEST_TIMEOUT_MS } from '@/lib/sync-config';
import { useFakeAbortTimeouts } from '@/test/abort-timeout';
import { CollabConnection, type CollabConnectionOptions } from './collab-connection';

const config = vi.hoisted(() => ({ token: null as null | (() => Promise<string>) }));
vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    constructor(options: { token: () => Promise<string> }) {
      config.token = options.token;
    }
    destroy() {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('gives up on a ticket request that is never answered, so the join is retried', async () => {
  vi.useFakeTimers();
  useFakeAbortTimeouts();
  vi.stubGlobal(
    'fetch',
    (_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      }),
  );
  const connection = new CollabConnection({
    name: 'issue:1',
    onUnreachable: () => {},
    url: 'ws://test',
  } as unknown as CollabConnectionOptions);
  connection.start();
  const failed = vi.fn();
  void config.token?.().catch(failed);

  await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS);
  // The provider turns a rejected token into "Failed to get token", which is retried.
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
  connection.stop();
});
