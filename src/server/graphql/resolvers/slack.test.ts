import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_ORG, TEST_TEAM, TEST_USER } from '../../../test/fixtures';
import { SlackIntegrationNotFoundError } from '../../services/slack.service';
import { slackResolvers } from './slack';

const setDefaultTeam = vi.fn();
const findById = vi.fn();
const ctx = (orgRole = 'admin') =>
  ({
    orgId: TEST_ORG.id,
    orgRole,
    services: {
      auditLog: { log: vi.fn().mockResolvedValue(undefined) },
      slack: { setDefaultTeam },
      team: { findById },
    },
    userId: TEST_USER.id,
  }) as never;
const call = (c = ctx()) =>
  slackResolvers.Mutation.slackSetDefaultTeam(null, { teamId: TEST_TEAM.id }, c);

describe('slackSetDefaultTeam', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    findById.mockResolvedValue({ archivedAt: null, id: TEST_TEAM.id, organizationId: TEST_ORG.id });
  });

  it('lets an org admin pick a team they do not belong to', async () => {
    setDefaultTeam.mockResolvedValue({ defaultTeamId: TEST_TEAM.id });
    await expect(call()).resolves.toMatchObject({ success: true });
  });

  it('refuses a plain member', async () => {
    await expect(call(ctx('member'))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });

  it.each([
    ['another org', { archivedAt: null, organizationId: 'other' }],
    ['the archive', { archivedAt: new Date(), organizationId: TEST_ORG.id }],
  ])('refuses a team of %s', async (_label, team) => {
    findById.mockResolvedValue(team);
    await expect(call()).rejects.toMatchObject({ message: 'Team not found' });
    expect(setDefaultTeam).not.toHaveBeenCalled();
  });

  it('reports only a missing integration as "not connected"', async () => {
    setDefaultTeam.mockRejectedValueOnce(new SlackIntegrationNotFoundError());
    await expect(call()).rejects.toMatchObject({ extensions: { code: 'NOT_FOUND' } });
    setDefaultTeam.mockRejectedValueOnce(new Error('connection lost'));
    await expect(call()).rejects.toThrow('connection lost');
  });
});
