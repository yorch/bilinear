import { childLogger } from './logger';
import { redis } from './redis';

const log = childLogger({ module: 'session-revocation' });

/** Redis channel the WebSocket server re-checks live connections on. */
export const SESSION_REVOKED_CHANNEL = 'session:revoked';

/** Whose connections to re-check: everyone in an org, or one person everywhere. */
export type SessionRevocation = { orgId: string } | { userId: string };

/**
 * Ask the WebSocket server to re-check matching connections now instead of on
 * its next sweep. For an org or an account that was locked; someone leaving one
 * org is already announced by their `OrganizationMember` 'D' SyncAction.
 *
 * Best effort: the sweep still closes the connection if this is lost, and every
 * HTTP request re-checks by itself.
 */
export function announceRevocation(revocation: SessionRevocation): void {
  redis.publish(SESSION_REVOKED_CHANNEL, JSON.stringify(revocation)).catch(err => {
    log.warn({ err }, 'could not announce a revoked session');
  });
}
