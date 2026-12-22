/** A name as people compare it: "Todo", "todo " and "TODO" are the same one. */
export function normalizeName(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** The row whose name reads the same as `name`, if there is one. */
export function findNameConflict<T extends { name: string }>(
  rows: readonly T[],
  name: string,
): T | undefined {
  const wanted = normalizeName(name);
  return rows.find(row => normalizeName(row.name) === wanted);
}
