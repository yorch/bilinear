/**
 * The state a team member's new issue starts in when none is picked: the team's
 * configured default, else its first backlog state, else the first state that is
 * not triage. Triage is for work arriving from outside the team, so a member's
 * own issue only lands there when the team has nothing else (or chose it as the
 * default).
 *
 * The client always sends the result: the server routes an issue with no state
 * to triage.
 */
export function defaultIssueStateId(
  team: { defaultIssueStateId?: string | null } | null | undefined,
  states: { archivedAt?: string | null; id: string; type: string }[],
): string | undefined {
  const usable = states.filter(s => !s.archivedAt);
  return (
    usable.find(s => s.id === team?.defaultIssueStateId) ??
    usable.find(s => s.type === 'backlog') ??
    usable.find(s => s.type !== 'triage') ??
    usable[0]
  )?.id;
}
