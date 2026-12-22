/**
 * Clamp a client-supplied `limit` to `[1, max]`, falling back to `dflt` when
 * the caller omitted it. The lower bound matters as much as the upper one: a
 * negative value is an error in a raw SQL `LIMIT` and means "from the other
 * end" to Prisma's `take`.
 */
export function clampLimit(limit: number | null | undefined, max: number, dflt: number): number {
  return Math.max(1, Math.min(limit ?? dflt, max));
}
