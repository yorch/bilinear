import type { Locale as DateFnsLocale } from 'date-fns';
import { differenceInCalendarDays, format, isToday } from 'date-fns';
import { parseDate } from './date-parse';

/**
 * Presentation only — deliberately carries no `label`. The display name of a
 * priority comes from `priorityLabelKey()` + `t()`
 * (`components/properties/priority-icon.tsx`); an English `label` here is a trap,
 * and was one: the issue context menu rendered it straight to screen, so the
 * priority submenu stayed English in every locale while every other priority UI
 * translated correctly.
 *
 * `bars` (0–3) and `urgent` describe the *shape* `PriorityIcon` draws, which is
 * what makes the levels distinguishable without colour (WCAG 1.4.1). This
 * replaced ASCII glyph strings (`'!!!'`, `'·'`, `'-'`): a text glyph cannot be
 * sized to a box, so the priority cell was a different width on every row and
 * re-ragged the whole list. `urgent` is its own shape rather than a fourth bar
 * because "urgent" is a category break, not one more step on the ramp.
 */
export const PRIORITY_CONFIG = {
  0: { bars: 0, color: 'var(--priority-none)', urgent: false },
  1: { bars: 3, color: 'var(--priority-urgent)', urgent: true },
  2: { bars: 3, color: 'var(--priority-high)', urgent: false },
  3: { bars: 2, color: 'var(--priority-medium)', urgent: false },
  4: { bars: 1, color: 'var(--priority-low)', urgent: false },
} as const;

export type Priority = keyof typeof PRIORITY_CONFIG;

/** The priority values, in display order. Labels come from `priorityLabelKey()`. */
export const PRIORITY_OPTIONS: { value: string }[] = [0, 1, 2, 3, 4].map(p => ({
  value: String(p),
}));

/** Emoji palette shared by comment and issue reaction pickers. */
export const QUICK_EMOJIS = ['👍', '👎', '❤️', '🎉', '😄', '🚀', '👀', '😕'] as const;

export function getPriorityConfig(priority: number) {
  return PRIORITY_CONFIG[priority as Priority] ?? PRIORITY_CONFIG[0];
}

/**
 * Returns a CSS color class for the due date indicator. A finished issue
 * (`completed` / `canceled` state type) is never overdue, so it stays muted.
 */
export function getDueDateColor(
  dueDate: string | null | undefined,
  stateType?: string | null,
): string {
  // A due date is a calendar day, not an instant: `new Date('2026-10-23')` is
  // UTC midnight, which is still the 22nd anywhere west of Greenwich.
  const date = parseDate(dueDate);
  if (!date || stateType === 'completed' || stateType === 'canceled') {
    return 'text-muted-foreground';
  }

  const daysUntil = differenceInCalendarDays(date, new Date());

  // Four distinct urgency levels. The status-token migration briefly collapsed
  // "due today" and "due within 3 days" onto one class (orange and yellow both
  // map to the warning role), which silently erased a level — they use the
  // high-contrast and the vivid warning token respectively to stay apart.
  if (daysUntil < 0) {
    return 'text-danger-subtle-foreground';
  }
  if (isToday(date)) {
    return 'text-warning-subtle-foreground';
  }
  if (daysUntil <= 3) {
    return 'text-warning-text';
  }
  return 'text-muted-foreground';
}

export function formatDueDate(
  dueDate: string | null | undefined,
  dateFnsLocale?: DateFnsLocale,
): string {
  const date = parseDate(dueDate);
  if (!date) {
    return '';
  }
  return format(date, 'MMM d', dateFnsLocale ? { locale: dateFnsLocale } : undefined);
}

/**
 * Derives a git-friendly branch name from an issue, e.g. `eng-123-fix-login-bug`.
 * Mirrors Linear's "Copy git branch name" — purely a client-side slug, not
 * backed by the (currently unused) `branchName` DB column.
 */
export function getBranchName(identifier: string, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/g, '');
  return slug ? `${identifier.toLowerCase()}-${slug}` : identifier.toLowerCase();
}
