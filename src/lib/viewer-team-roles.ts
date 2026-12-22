import { observable, runInAction } from 'mobx';
import { gqlQuery } from '@/lib/graphql';
import { createClientLogger } from '@/lib/logger';

const log = createClientLogger('ViewerTeamRoles');

const VIEWER_TEAM_MEMBERSHIPS_QUERY = `
  query ViewerTeamMemberships {
    viewerTeamMemberships { id teamId role }
  }
`;

type TeamRole = 'admin' | 'guest' | 'member';

/**
 * The signed-in user's role per team; null for a team they are not on. A team
 * without an entry has not been looked up yet. Memberships are not part of the
 * sync stream's client cache, so `useViewerTeamRoleSync` fetches them.
 */
const roles = observable.map<string, TeamRole | null>();
/** False until the first lookup has ended, whether or not it worked. */
const settled = observable.box(false);
let latestRequest = 0;

/** Re-read the viewer's memberships; `teamIds` are the teams the client knows. */
export async function loadViewerTeamRoles(teamIds: readonly string[]): Promise<void> {
  const request = ++latestRequest;
  try {
    const memberships = await gqlQuery<Array<{ role: TeamRole; teamId: string }>>(
      VIEWER_TEAM_MEMBERSHIPS_QUERY,
      {},
      'viewerTeamMemberships',
    );
    if (request === latestRequest) {
      const roleByTeam = new Map(memberships.map(m => [m.teamId, m.role]));
      runInAction(() => roles.replace(teamIds.map(id => [id, roleByTeam.get(id) ?? null])));
    }
  } catch (err) {
    // Only hides controls the server refuses anyway; keep what is known.
    log.warn('Could not load team roles', err);
  }
  if (request === latestRequest) {
    runInAction(() => settled.set(true));
  }
}

export function clearViewerTeamRoles(): void {
  latestRequest++;
  runInAction(() => {
    roles.clear();
    settled.set(false);
  });
}

/**
 * Whether the viewer may create issues in, or move them to, the team: members
 * who are not guests, org admins included. False while the first lookup is on
 * its way: a control that appears late is better than one that is taken away or
 * refused. True for a team that lookup did not cover, and after a failed one.
 */
export function canWriteToTeam(teamId: string): boolean {
  const role = roles.get(teamId);
  return role !== null && role !== 'guest' && !isTeamRolePending(teamId);
}

/**
 * True only once it is known that the viewer is not on the team. They may still
 * read a public one.
 */
export function isOffTeam(teamId: string): boolean {
  return roles.get(teamId) === null;
}

/**
 * True while the first lookup is still on its way, for reads and controls that
 * would be refused. Not after a failed one: then the server decides.
 */
export function isTeamRolePending(teamId: string): boolean {
  return !roles.has(teamId) && !settled.get();
}

/** True only for a known guest of the team. */
export function isViewerTeamGuest(teamId: string): boolean {
  return roles.get(teamId) === 'guest';
}
