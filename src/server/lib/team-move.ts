interface MoveState {
  id: string;
  name: string;
  type: string;
}

/**
 * The workflow state an issue lands in when it moves to another team: the
 * same-named state if the target has one, else the first state of the same
 * type, else the target's default, else its first state. `candidates` are the
 * target's live states in `position` order. Shared by the single-issue move and
 * by team deletion so the two cannot disagree about where "In Review" goes.
 */
export function pickStateForTeamMove<T extends MoveState>(
  current: Pick<MoveState, 'name' | 'type'> | null | undefined,
  candidates: readonly T[],
  targetDefaultStateId: string | null,
): T | null {
  return (
    candidates.find(c => c.name === current?.name) ??
    candidates.find(c => c.type === current?.type) ??
    candidates.find(c => c.id === targetDefaultStateId) ??
    candidates[0] ??
    null
  );
}
