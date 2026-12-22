export interface LandingTeamCandidate {
  /** Whether the viewer has a membership row on this team. */
  isMember: boolean;
  key: string;
  private: boolean;
}

/**
 * The team a workspace root should forward to: the first one, in the order
 * given, that the viewer is on, else the first they can open. A private team they don't belong to
 * is skipped (org owners/admins see every team, matching the `teams` query),
 * because redirecting there lands on "Team not found".
 */
export function pickLandingTeamKey(
  teams: readonly LandingTeamCandidate[],
  viewerIsOrgAdmin: boolean,
): string | null {
  const landing = teams.find(t => t.isMember) ?? teams.find(t => !t.private || viewerIsOrgAdmin);
  return landing?.key ?? null;
}
