import crypto from 'node:crypto';

const SCOPED_TOKEN_RE = /^o([0-9a-f]{32})[A-Za-z0-9_-]{31}$/;

/**
 * Mint a calendar feed token. An ordinary one is 64 hex characters and covers
 * every workspace its owner belongs to. One minted from an SSO session embeds
 * the org it may cover (`o` + org id + random, also 64 characters), because the
 * token outlives the session and the owner may join other workspaces later.
 */
export function createCalendarFeedToken(orgId: string | null): string {
  if (!orgId) {
    return crypto.randomBytes(32).toString('hex');
  }
  const secret = crypto.randomBytes(24).toString('base64url').slice(0, 31);
  return `o${orgId.replaceAll('-', '').toLowerCase()}${secret}`;
}

/** The org a feed token is restricted to, or null when it covers all of them. */
export function feedTokenOrgId(token: string): string | null {
  const hex = SCOPED_TOKEN_RE.exec(token)?.[1];
  return hex
    ? [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join(
        '-',
      )
    : null;
}
