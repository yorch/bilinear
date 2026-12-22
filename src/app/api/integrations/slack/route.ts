import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { env } from '@/server/lib/env';
import { signSlackOAuthState } from '@/server/lib/jwt';
import { prisma } from '@/server/lib/prisma';
import { isOrgAdmin, requireAuthContext } from '@/server/middleware/auth';

/**
 * GET /api/integrations/slack
 *
 * Initiates the Slack OAuth (v2) flow. Caller must be an org owner/admin.
 * Redirects to Slack's authorize endpoint with a signed state carrying
 * {orgId, userId} so the callback can complete the connection.
 */
export async function GET(req: NextRequest) {
  const clientId = process.env.SLACK_CLIENT_ID;
  if (!clientId) {
    return NextResponse.json({ error: 'Slack integration is not configured' }, { status: 503 });
  }

  // Re-checks the user, org and membership against the DB, so a deactivated
  // user or suspended org can't start a connection off a still-valid JWT.
  // Cookie-only: this is a browser navigation, not an API-key surface.
  const authResult = await requireAuthContext(req, prisma, {
    allowHeader: false,
    unauthorizedMessage: 'Not authenticated',
  });
  if ('response' in authResult) {
    return authResult.response;
  }
  const { ctx } = authResult;
  if (!isOrgAdmin(ctx)) {
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
  }

  const state = await signSlackOAuthState({ orgId: ctx.orgId, userId: ctx.userId });
  const appUrl = env.APP_URL;
  const redirectUri = `${appUrl}/api/integrations/slack/callback`;

  const authUrl = new URL('https://slack.com/oauth/v2/authorize');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  // commands: receive the slash command; chat:write: post the confirmation.
  authUrl.searchParams.set('scope', 'commands,chat:write');
  authUrl.searchParams.set('state', state);

  return NextResponse.redirect(authUrl.toString());
}
