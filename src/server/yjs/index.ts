/**
 * Entry point for the standalone YJS collaborative editing server.
 *
 * Run with:  yarn yjs:server
 * Default port: 1234 (override with YJS_PORT env var).
 *
 * Auth uses the same JWT_SECRET as the main WS server (ws_ticket tokens).
 */

import { env } from '@/server/lib/env';
import { childLogger } from '@/server/lib/logger';
import { updateEffectsIdle } from '@/server/services/issue-update';
import { server } from './server';

const log = childLogger({ module: 'yjs' });
const PORT = env.YJS_PORT;

if (!process.env.JWT_SECRET) {
  log.fatal('JWT_SECRET is not set — cannot verify ws_ticket tokens');
  process.exit(1);
}

server
  .listen(PORT)
  .then(() => {
    log.info({ port: PORT }, 'YJS collaborative editing server ready');
  })
  .catch((err: unknown) => {
    log.fatal({ err }, 'Failed to start YJS server');
    process.exit(1);
  });

/** Shorter than the 10s most process managers allow before SIGKILL. */
const SHUTDOWN_DEADLINE_MS = 8_000;

async function shutdown() {
  // `destroy()` waits for every room to store and unload. One that cannot be
  // stored never unloads, so the wait needs an end.
  const stopped = await Promise.race([
    server
      .destroy()
      .then(updateEffectsIdle)
      .then(() => true),
    new Promise<false>(resolve => setTimeout(() => resolve(false), SHUTDOWN_DEADLINE_MS)),
  ]);
  if (!stopped) {
    log.error('Shutdown deadline passed with YJS documents still unsaved');
  }
  process.exit(stopped ? 0 : 1);
}

process.on('SIGTERM', shutdown);
// SIGINT handles Ctrl+C in local dev / some container runtimes
process.on('SIGINT', shutdown);
