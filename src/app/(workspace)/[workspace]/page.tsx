import { redirect } from 'next/navigation';
import { pickLandingTeamKey } from '@/server/lib/landing-team';
import { prisma } from '@/server/lib/prisma';
import { readSessionClaim } from '@/server/lib/session-claim';
import { WorkspaceNoTeams } from './workspace-no-teams';

/**
 * Workspace root: /<workspace> always forwards to a team (see
 * `pickLandingTeamKey`), which workspace-level URLs in tests and the UI rely on.
 */
export default async function WorkspacePage({
  params,
}: {
  params: Promise<{ workspace: string }>;
}) {
  const { workspace } = await params;

  const claim = await readSessionClaim();
  const org = await prisma.organization.findUnique({
    select: {
      id: true,
      members: {
        select: { role: true },
        where: { userId: claim?.userId ?? '' },
      },
      teams: {
        orderBy: { createdAt: 'asc' },
        select: {
          key: true,
          memberships: { select: { id: true }, take: 1, where: { userId: claim?.userId ?? '' } },
          private: true,
        },
        where: { archivedAt: null },
      },
    },
    where: { urlKey: workspace },
  });

  const role = org?.members[0]?.role;
  const landingKey = pickLandingTeamKey(
    (org?.teams ?? []).map(t => ({
      isMember: t.memberships.length > 0,
      key: t.key,
      private: t.private,
    })),
    role === 'owner' || role === 'admin',
  );
  if (landingKey) {
    redirect(`/${workspace}/team/${landingKey}`);
  }

  // No teams yet — prompt the user to create one
  return <WorkspaceNoTeams />;
}
