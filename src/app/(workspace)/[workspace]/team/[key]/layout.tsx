'use client';

import { observer } from 'mobx-react-lite';
import { useParams } from 'next/navigation';
import { TeamReadOnlyNotice } from '@/components/teams/team-read-only-notice';
import { useStore } from '@/providers/store-provider';

/** Every page of a team tells someone who isn't on it so, and offers to join. */
const TeamLayout = observer(function TeamLayout({ children }: { children: React.ReactNode }) {
  const { key } = useParams<{ key: string }>();
  const { teamStore } = useStore();
  return (
    <>
      <TeamReadOnlyNotice teamId={teamStore.findByKey(key)?.id} />
      {children}
    </>
  );
});

export default TeamLayout;
