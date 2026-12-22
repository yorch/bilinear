'use client';

import { ModalDialog, ModalHeader } from '@/components/ui/modal-dialog';
import { useModKey } from '@/hooks/use-mod-key';
import { useTranslations } from '@/hooks/use-translations';

interface ShortcutEntry {
  /** A second, equivalent binding, shown after the primary one ("1 / A"). */
  alias?: string[];
  descriptionKey: string;
  keys: string[];
}

interface ShortcutSection {
  shortcuts: ShortcutEntry[];
  titleKey: string;
}

/**
 * Every entry here must have a live handler (`useHotkeys` in
 * `use-issue-list-page.ts` / `workspace-client.tsx`). The modal is not a
 * roadmap — an advertised key that does nothing reads as a broken app.
 */
/** Placeholder swapped for the platform's modifier label at render time. */
const MOD = '$mod';

const SECTIONS: ShortcutSection[] = [
  {
    shortcuts: [
      { descriptionKey: 'layout.shortcutHelp.commandPalette', keys: [MOD, 'K'] },
      { descriptionKey: 'layout.shortcutHelp.toggleSidebar', keys: [MOD, 'B'] },
      { descriptionKey: 'layout.shortcutHelp.createIssue', keys: ['C'] },
      { descriptionKey: 'layout.shortcutHelp.openShortcuts', keys: ['?'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.global',
  },
  {
    shortcuts: [
      { descriptionKey: 'layout.shortcutHelp.goToMyIssues', keys: ['G', 'I'] },
      { descriptionKey: 'layout.shortcutHelp.goToInbox', keys: ['G', 'N'] },
      { descriptionKey: 'layout.shortcutHelp.goToTeamIssues', keys: ['G', 'T'] },
      { descriptionKey: 'layout.shortcutHelp.goToTeamBacklog', keys: ['G', 'B'] },
      { descriptionKey: 'layout.shortcutHelp.goToTeamCycles', keys: ['G', 'C'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.navigation',
  },
  {
    shortcuts: [
      { descriptionKey: 'layout.shortcutHelp.moveDown', keys: ['J'] },
      { descriptionKey: 'layout.shortcutHelp.moveUp', keys: ['K'] },
      { descriptionKey: 'layout.shortcutHelp.toggleSelectIssue', keys: ['X'] },
      { descriptionKey: 'layout.shortcutHelp.openIssue', keys: ['Enter'] },
      { descriptionKey: 'layout.shortcutHelp.closeDeselect', keys: ['Esc'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.issueList',
  },
  {
    shortcuts: [
      { descriptionKey: 'layout.shortcutHelp.setStatus', keys: ['S'] },
      { descriptionKey: 'layout.shortcutHelp.setAssignee', keys: ['A'] },
      { descriptionKey: 'layout.shortcutHelp.setPriority', keys: ['P'] },
      { descriptionKey: 'layout.shortcutHelp.setLabel', keys: ['L'] },
      { descriptionKey: 'layout.shortcutHelp.setDueDate', keys: ['D'] },
      { descriptionKey: 'layout.shortcutHelp.setEstimate', keys: ['Shift', 'E'] },
      { descriptionKey: 'layout.shortcutHelp.setProject', keys: ['Shift', 'P'] },
      { descriptionKey: 'layout.shortcutHelp.setCycle', keys: ['Q'] },
      { descriptionKey: 'layout.shortcutHelp.assignToMe', keys: ['I'] },
      { descriptionKey: 'layout.shortcutHelp.copyIssueId', keys: [MOD, '.'] },
      { descriptionKey: 'layout.shortcutHelp.toggleSubscription', keys: ['Shift', 'S'] },
      { descriptionKey: 'layout.shortcutHelp.archiveIssue', keys: ['⌫'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.issueActions',
  },
  {
    // Live only on a team's Triage page (`triage/page.tsx`); J / K move
    // through the queue there exactly as in the issue list.
    shortcuts: [
      { alias: ['A'], descriptionKey: 'layout.shortcutHelp.triageAccept', keys: ['1'] },
      { alias: ['M'], descriptionKey: 'layout.shortcutHelp.triageDuplicate', keys: ['2'] },
      { alias: ['D'], descriptionKey: 'layout.shortcutHelp.triageDecline', keys: ['3'] },
      { alias: ['S'], descriptionKey: 'layout.shortcutHelp.triageSnooze', keys: ['H'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.triage',
  },
  {
    shortcuts: [
      { descriptionKey: 'layout.shortcutHelp.listView', keys: ['Alt', '1'] },
      { descriptionKey: 'layout.shortcutHelp.boardView', keys: ['Alt', '2'] },
      { descriptionKey: 'layout.shortcutHelp.timelineView', keys: ['Alt', '3'] },
    ],
    titleKey: 'layout.shortcutHelp.sections.view',
  },
];

interface ShortcutHelpModalProps {
  onClose: () => void;
  open: boolean;
}

function KbdGroup({ keys }: { keys: string[] }) {
  return (
    <span className="flex shrink-0 items-center gap-0.5 whitespace-nowrap">
      {keys.map((k, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: static shortcut key arrays never reorder
        <span className="flex items-center gap-0.5" key={`${k}-${i}`}>
          {i > 0 && <span className="text-xs text-muted-foreground">+</span>}
          <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 text-xs font-mono">
            {k}
          </kbd>
        </span>
      ))}
    </span>
  );
}

export function ShortcutHelpModal({ onClose, open }: ShortcutHelpModalProps) {
  const t = useTranslations();
  const modKey = useModKey();

  // `ModalDialog` owns the focus trap, backdrop click and the Escape → `cancel`
  // contract; the previous hand-rolled dialog listened on `window` and let
  // focus wander behind the overlay.
  return (
    <ModalDialog
      aria-label={t('layout.shortcutHelp.title')}
      maxWidth="xl"
      onClose={onClose}
      open={open}
    >
      <ModalHeader title={t('layout.shortcutHelp.title')} />

      {/* Body — two-column grid of sections */}
      <section
        aria-label={t('layout.shortcutHelp.title')}
        className="max-h-[70vh] overflow-y-auto rounded-md p-6 focus-visible:outline-offset-[-2px]"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region with nothing focusable inside is otherwise unreachable by keyboard
        tabIndex={0}
      >
        <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2 gap-y-6">
          {SECTIONS.map(section => (
            <div key={section.titleKey}>
              <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t(section.titleKey)}
              </p>
              <div className="space-y-1.5">
                {section.shortcuts.map(shortcut => (
                  <div
                    className="flex items-center justify-between gap-4"
                    key={shortcut.descriptionKey}
                  >
                    <span className="text-sm text-foreground-secondary">
                      {t(shortcut.descriptionKey)}
                    </span>
                    <span className="flex shrink-0 items-center gap-1">
                      <KbdGroup keys={shortcut.keys.map(k => (k === MOD ? modKey : k))} />
                      {shortcut.alias ? (
                        <>
                          <span aria-hidden="true" className="text-xs text-muted-foreground">
                            /
                          </span>
                          <KbdGroup keys={shortcut.alias} />
                        </>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Footer */}
      <div className="flex items-center justify-end border-t border-border px-6 py-3">
        <span className="text-xs text-muted-foreground">
          {t('layout.shortcutHelp.pressPrefix')}{' '}
          <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 text-xs font-mono">
            Esc
          </kbd>{' '}
          {t('layout.shortcutHelp.pressSuffix')}
        </span>
      </div>
    </ModalDialog>
  );
}
