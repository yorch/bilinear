/** The fields the scoping rules read; store rows and view models both fit. */
export interface ScopedLabel {
  archivedAt?: string | null;
  id: string;
  name: string;
  /** Unset or null for a workspace-wide label. */
  teamId?: string | null;
}

/**
 * The labels a picker may offer: workspace-wide ones, plus the team's own when
 * every issue in question belongs to that one team. The server silently drops
 * another team's label, so offering it only looks like it worked.
 *
 * `appliedIds` are always kept, so a label already on an issue can be removed.
 */
export function pickableLabels<T extends ScopedLabel>(
  labels: readonly T[],
  teamIds: ReadonlyArray<string | null | undefined>,
  appliedIds: readonly string[] = [],
): T[] {
  const [first] = teamIds;
  const sharedTeamId = first && teamIds.every(id => id === first) ? first : null;
  return labels.filter(
    l => appliedIds.includes(l.id) || (!l.archivedAt && (!l.teamId || l.teamId === sharedTeamId)),
  );
}

/** A team's settings list: what its pickers offer, by name. */
export function labelsForTeam<T extends ScopedLabel>(labels: readonly T[], teamId: string): T[] {
  return pickableLabels(labels, [teamId]).sort((a, b) => a.name.localeCompare(b.name));
}
