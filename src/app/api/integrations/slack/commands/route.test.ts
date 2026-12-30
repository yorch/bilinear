import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const handleSlashCommand = vi.hoisted(() => vi.fn());
vi.mock('@/server/lib/prisma', () => ({ prisma: {} }));
vi.mock('@/server/lib/redis', () => ({ redis: {} }));
vi.mock('@/server/config', () => ({ config: {} }));
vi.mock('@/server/services/issue-update-deps', () => ({
  createIssueUpdateDeps: () => ({ issue: {} }),
}));
vi.mock('@/server/services/slack.service', async original => {
  const actual = await original<typeof import('@/server/services/slack.service')>();
  return {
    SlackService: class {
      static verifySlashSignature = actual.SlackService.verifySlashSignature;
      handleSlashCommand = handleSlashCommand;
    },
  };
});

import { MAX_SLACK_COMMAND_BODY_BYTES } from '@/server/lib/limits';
import { POST } from './route';

const SECRET = 'signing-secret';

function post(body: string, sign = true) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${crypto.createHmac('sha256', SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  return POST(
    new NextRequest('http://localhost:3000/api/integrations/slack/commands', {
      body,
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': sign ? signature : 'v0=bad',
      },
      method: 'POST',
    }),
  );
}

describe('POST /api/integrations/slack/commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SLACK_SIGNING_SECRET', SECRET);
    handleSlashCommand.mockResolvedValue({ response_type: 'in_channel', text: 'Created' });
  });

  it('verifies the signature over the exact bytes it read, then runs the command', async () => {
    const res = await post('team_id=T1&text=Fix+the+thing&user_name=ada&command=%2Fbilinear');
    expect(res.status).toBe(200);
    expect(handleSlashCommand).toHaveBeenCalledWith(
      { command: '/bilinear', team_id: 'T1', text: 'Fix the thing', user_name: 'ada' },
      expect.anything(),
    );
  });

  it('refuses a bad signature', async () => {
    expect((await post('team_id=T1', false)).status).toBe(401);
    expect(handleSlashCommand).not.toHaveBeenCalled();
  });

  it('refuses a body over the cap with 413 — even a correctly signed one', async () => {
    const res = await post(`team_id=T1&text=${'x'.repeat(MAX_SLACK_COMMAND_BODY_BYTES)}`);
    expect(res.status).toBe(413);
    expect(handleSlashCommand).not.toHaveBeenCalled();
  });
});
