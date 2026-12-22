/** The fields manual (drag) order is decided by. */
export interface OrderedIssue {
  createdAt?: string;
  id: string;
  sortOrder?: number;
}

/** One value to store on one or more issues. Entries with several ids go out as one bulk update. */
export interface SortOrderWrite {
  ids: string[];
  sortOrder: number;
}

const orderOf = (issue: OrderedIssue): number => issue.sortOrder ?? 0;

/**
 * Manual order: `sortOrder`, then creation date, then id.
 *
 * Every new issue is created with sortOrder 0, so ties are the normal case. The
 * tie-break must not depend on the order the caller happened to hold the rows
 * in: `planReorder` moves a whole tied run by giving it one shared new value,
 * which only keeps the run's internal order if every client breaks ties alike.
 */
export function compareManualOrder(a: OrderedIssue, b: OrderedIssue): number {
  return (
    orderOf(a) - orderOf(b) ||
    (a.createdAt ?? '').localeCompare(b.createdAt ?? '') ||
    a.id.localeCompare(b.id)
  );
}

/** Strictly between two neighbours; past the end when one is missing. Null when nothing fits. */
function between(low: number | undefined, high: number | undefined): number | null {
  if (low === undefined && high === undefined) {
    return null;
  }
  if (low === undefined) {
    return (high as number) - 1;
  }
  if (high === undefined) {
    return low + 1;
  }
  const mid = (low + high) / 2;
  return mid > low && mid < high ? mid : null;
}

/**
 * The `sortOrder` writes that put `draggedId` where it was dropped.
 *
 * `column` is the target column in drawn order (`compareManualOrder`), with or
 * without the dragged issue. `overId` is the card it was dropped on, or null for
 * the column itself (the end). Within a column a drop follows arrayMove: moving
 * down lands after the card, moving up lands before it. From another column it
 * lands before the card.
 *
 * Usually one write. When the neighbours tie, the smaller side of the tied run
 * is shifted out of the way with a single shared value, so the result stays at
 * two entries however long the run is. Only when floating point has no room left
 * between neighbours is the whole column renumbered.
 */
export function planReorder(
  column: OrderedIssue[],
  draggedId: string,
  overId: string | null,
): SortOrderWrite[] {
  if (overId === draggedId) {
    return [];
  }
  const from = column.findIndex(i => i.id === draggedId);
  const rest = column.filter(i => i.id !== draggedId);
  const over = overId === null ? -1 : (from >= 0 ? column : rest).findIndex(i => i.id === overId);
  const to = over >= 0 ? over : rest.length;
  if (rest.length === 0 || to === from) {
    return [];
  }

  const above = rest[to - 1];
  const below = rest[to];
  const low = above && orderOf(above);
  const high = below && orderOf(below);
  const direct = between(low, high);
  if (direct !== null) {
    return [{ ids: [draggedId], sortOrder: direct }];
  }

  if (low === high && low !== undefined) {
    const run = rest.filter(i => orderOf(i) === low);
    const start = rest.indexOf(run[0] as OrderedIssue);
    const upper = rest.slice(start, to);
    const lower = rest.slice(to, start + run.length);
    const shiftUp = upper.length <= lower.length;
    const moving = shiftUp ? upper : lower;
    const outer = shiftUp ? rest[start - 1] : rest[start + run.length];
    const outerOrder = outer && orderOf(outer);
    const shifted = shiftUp ? between(outerOrder, low) : between(low, outerOrder);
    if (shifted !== null) {
      const slot = shiftUp ? between(shifted, low) : between(low, shifted);
      if (slot !== null) {
        return [
          { ids: moving.map(i => i.id), sortOrder: shifted },
          { ids: [draggedId], sortOrder: slot },
        ];
      }
    }
  }

  const finalIds = rest.map(i => i.id);
  finalIds.splice(to, 0, draggedId);
  return finalIds.map((id, index) => ({ ids: [id], sortOrder: index }));
}
