import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { config } from '@/server/config';
import { MAX_SLACK_COMMAND_BODY_BYTES } from '@/server/lib/limits';
import { childLogger } from '@/server/lib/logger';
import { prisma } from '@/server/lib/prisma';
import { bindRequestContext, withRequestContext } from '@/server/lib/request-context';
import { readBodyCapped } from '@/server/lib/request-security';
import { createIssueUpdateDeps } from '@/server/services/issue-update-deps';
import { SlackService } from '@/server/services/slack.service';

const log = childLogger({ module: 'slack-commands' });

/**
 * POST /api/integrations/slack/commands
 *
 * Slash-command endpoint (configured once in the Slack app). Verifies the
 * request signature with SLACK_SIGNING_SECRET, then routes to the org that
 * owns the Slack workspace (team_id) to create an issue. Slash commands have
 * a fixed URL, so routing is by team_id rather than an org query param.
 */
async function handlePost(req: NextRequest) {
  // Bounded read first: the body is buffered before its signature can be
  // checked, so an unauthenticated caller must not choose how much.
  const body = await readBodyCapped(req, MAX_SLACK_COMMAND_BODY_BYTES);
  if (!body) {
    return NextResponse.json({ error: 'Payload too large' }, { status: 413 });
  }
  const rawBody = body.toString('utf8');
  const ok = SlackService.verifySlashSignature(
    rawBody,
    req.headers.get('x-slack-request-timestamp'),
    req.headers.get('x-slack-signature'),
    process.env.SLACK_SIGNING_SECRET,
  );
  if (!ok) {
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  const params = new URLSearchParams(rawBody);
  const teamId = params.get('team_id');
  if (!teamId) {
    return NextResponse.json({ error: 'Missing team_id' }, { status: 400 });
  }
  bindRequestContext({ slackTeamId: teamId });

  try {
    const deps = createIssueUpdateDeps(prisma, config);
    const service = new SlackService(prisma, deps.issue);
    const result = await service.handleSlashCommand(
      {
        command: params.get('command') ?? '/bilinear',
        team_id: teamId,
        text: params.get('text') ?? '',
        user_name: params.get('user_name') ?? 'someone',
      },
      deps,
    );
    return NextResponse.json(result);
  } catch (err) {
    log.error({ err }, 'Slack slash command failed');
    return NextResponse.json({
      response_type: 'ephemeral',
      text: 'Something went wrong handling that command.',
    });
  }
}

export const POST = withRequestContext('integrations/slack/commands', handlePost);
