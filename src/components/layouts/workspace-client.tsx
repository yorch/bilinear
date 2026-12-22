'use client';

import { observer } from 'mobx-react-lite';
import dynamic from 'next/dynamic';
import { useParams } from 'next/navigation';
import { useCallback, useEffect } from 'react';
import { GlobalCreateIssueModal } from '@/components/issues/global-create-issue-modal';
import { ConnectionToasts } from '@/components/layouts/connection-toasts';
import { ShortcutHelpModal } from '@/components/layouts/shortcut-help-modal';
import { useNotificationSync } from '@/components/notifications/use-notification-sync';
import { CreateTeamModal } from '@/components/teams/create-team-modal';
import { useChord, useHotkeys } from '@/hooks/use-hotkeys';
import { useOfflineLinkGuard, useOfflineSafeRouter } from '@/hooks/use-offline-navigation';
import { useRecentItems } from '@/hooks/use-recent-items';
import { useTranslations } from '@/hooks/use-translations';
import { useViewerTeamRoleSync } from '@/hooks/use-viewer-team-role-sync';
import { afterHydration } from '@/lib/after-hydration';
import type { DBTeam, DBWorkflowState } from '@/lib/db';
import { gql } from '@/lib/graphql';
import { TEAM_CREATE_MUTATION } from '@/lib/graphql-queries';
import { toast } from '@/lib/toast';
import { gqlError } from '@/lib/utils';
import { useStore } from '@/providers/store-provider';

// Lazy-load CommandPalette: its bundle only ships to the browser after the
// user first opens the palette (Cmd+K). ssr:false because it has
// no meaningful server rendering — it's a popover gated by uiStore state.
const CommandPalette = dynamic(() => import('@/components/command-palette/command-palette'), {
  ssr: false,
});

/**
 * Client-only wrapper for the workspace layout.
 * Registers global shortcuts (Cmd+K command palette, Cmd+B sidebar toggle)
 * and renders the lazy-loaded CommandPalette and CreateTeamModal.
 * Must be inside StoreProvider and SyncProvider to access stores.
 */
export const WorkspaceClient = observer(function WorkspaceClient({
  children,
}: {
  children: React.ReactNode;
}) {
  const { uiStore, teamStore, workflowStateStore } = useStore();
  const t = useTranslations();
  const params = useParams<{ key?: string; workspace: string }>();
  const workspaceKey = params.workspace;
  const { items: recentItems } = useRecentItems(workspaceKey);
  const router = useOfflineSafeRouter();

  useNotificationSync();
  useViewerTeamRoleSync();
  useOfflineLinkGuard();

  // Opening an issue or writing one has to work offline, also the first time in
  // this tab, so their chunks are fetched ahead of need.
  useEffect(
    () =>
      afterHydration(() => {
        void Promise.allSettled([
          import('@/components/issues/issue-detail-panel'),
          import('@/components/editor/tiptap-editor'),
          import('@/components/command-palette/command-palette'),
        ]);
      }),
    [],
  );

  useHotkeys(['meta+k', 'ctrl+k'], () => uiStore.toggleCommandPalette(), { allowInInput: true }, [
    uiStore,
  ]);
  useHotkeys(['meta+b', 'ctrl+b'], () => uiStore.toggleSidebarCollapsed(), {}, [uiStore]);
  useHotkeys('?', () => uiStore.toggleShortcutHelp(), { allowInDialog: uiStore.shortcutHelpOpen }, [
    uiStore,
  ]);

  // Global shortcuts advertised in the shortcut-help modal — registered here
  // so they work on every workspace page, not just the team issues page.
  useHotkeys('c', () => uiStore.openCreateIssueModal(), {}, [uiStore]);
  useChord('g', 'i', () => router.push(`/${workspaceKey}/my-issues`), [workspaceKey]);
  useChord('g', 'n', () => router.push(`/${workspaceKey}/inbox`), [workspaceKey]);

  // Team chords: the team on screen, else the first one alphabetically — the
  // same fallback the create-issue modal uses. A workspace with no team yet
  // has nowhere to go, so the chord does nothing.
  const goToTeamPage = (suffix: '' | '/backlog' | '/cycles') => {
    const team =
      (params.key ? teamStore.findByKey(params.key) : null) ??
      [...teamStore.all].sort((a, b) => a.name.localeCompare(b.name))[0];
    if (team) {
      router.push(`/${workspaceKey}/team/${team.key}${suffix}`);
    }
  };
  useChord('g', 't', () => goToTeamPage(''), [workspaceKey, params.key, teamStore.all]);
  useChord('g', 'b', () => goToTeamPage('/backlog'), [workspaceKey, params.key, teamStore.all]);
  useChord('g', 'c', () => goToTeamPage('/cycles'), [workspaceKey, params.key, teamStore.all]);

  const handleCreateTeam = useCallback(
    async (input: { name: string; key: string; description?: string; private: boolean }) => {
      const result = await gql(TEAM_CREATE_MUTATION, { input });
      if (result.errors?.length) {
        throw new Error(gqlError(result, t('teams.failedToCreate')));
      }
      const payload = result.data?.teamCreate as {
        team?: DBTeam & { states?: DBWorkflowState[] };
      };
      const team = payload?.team;
      if (team) {
        const { states, ...teamData } = team;
        teamStore.applySyncAction('I', teamData.id, teamData);
        if (states) {
          for (const state of states) {
            workflowStateStore.applySyncAction('I', state.id, state);
          }
        }
        toast.success(t('teams.createdToast', { name: team.name }));
        if (workspaceKey) {
          router.push(`/${workspaceKey}/team/${team.key}`);
        }
      }
    },
    [teamStore, workflowStateStore, workspaceKey, router, t],
  );

  return (
    <>
      {children}
      {uiStore.commandPaletteOpen && <CommandPalette recentItems={recentItems} />}
      <GlobalCreateIssueModal />
      <ConnectionToasts />
      <CreateTeamModal
        onClose={() => uiStore.closeCreateTeamModal()}
        onSubmit={handleCreateTeam}
        open={uiStore.createTeamModalOpen}
      />
      <ShortcutHelpModal
        onClose={() => uiStore.closeShortcutHelp()}
        open={uiStore.shortcutHelpOpen}
      />
    </>
  );
});
