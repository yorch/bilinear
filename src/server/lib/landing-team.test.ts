import { describe, expect, it } from 'vitest';
import { pickLandingTeamKey } from './landing-team';

const teams = [
  { isMember: false, key: 'SEC', private: true },
  { isMember: false, key: 'ENG', private: false },
  { isMember: true, key: 'OPS', private: true },
];

describe('pickLandingTeamKey', () => {
  it('skips an older private team the viewer is not in', () => {
    expect(pickLandingTeamKey(teams.slice(0, 2), false)).toBe('ENG');
  });

  it('prefers a team the viewer is on to an older one they can only read', () => {
    expect(pickLandingTeamKey(teams, false)).toBe('OPS');
    expect(pickLandingTeamKey(teams, true)).toBe('OPS');
  });

  it('lets org admins on no team land on the oldest even when private', () => {
    expect(pickLandingTeamKey(teams.slice(0, 2), true)).toBe('SEC');
  });

  it('accepts a private team the viewer belongs to', () => {
    expect(pickLandingTeamKey([teams[0], teams[2]], false)).toBe('OPS');
  });

  it('returns null when nothing is accessible', () => {
    expect(pickLandingTeamKey([teams[0]], false)).toBeNull();
    expect(pickLandingTeamKey([], true)).toBeNull();
  });
});
