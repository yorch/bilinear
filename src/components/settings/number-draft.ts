/**
 * Validation for a number knob's text draft, before anything is sent.
 *
 * The old commit path did `Number(draft)`, and `Number('')` is `0` — so
 * clearing a numeric field and tabbing away silently stored zero (a log sample
 * rate of 0, "0 upcoming cycles", a 0-day invite expiry). An empty or
 * non-numeric draft is therefore rejected here, with the reason, rather than
 * coerced.
 */
export type NumberDraftResult =
  | { ok: true; value: number }
  | { ok: false; reason: 'empty' | 'fraction' | 'invalid' | 'range' };

export function parseNumberDraft(
  draft: string,
  bounds: { integer?: boolean; max?: number | null; min?: number | null } = {},
): NumberDraftResult {
  const trimmed = draft.trim();
  if (trimmed === '') {
    return { ok: false, reason: 'empty' };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    return { ok: false, reason: 'invalid' };
  }
  if (bounds.integer && !Number.isInteger(value)) {
    return { ok: false, reason: 'fraction' };
  }
  if (
    (bounds.min !== null && bounds.min !== undefined && value < bounds.min) ||
    (bounds.max !== null && bounds.max !== undefined && value > bounds.max)
  ) {
    return { ok: false, reason: 'range' };
  }
  return { ok: true, value };
}

export type TextDraftResult =
  | { ok: true; value: string }
  | { ok: false; reason: 'empty' | 'tooLong' };

/** The registry's rule for text knobs: trimmed, with `bounds` limiting the length. */
export function parseTextDraft(
  draft: string,
  bounds: { max?: number | null; min?: number | null } = {},
): TextDraftResult {
  const value = draft.trim();
  if (value.length < (bounds.min ?? 0)) {
    return { ok: false, reason: 'empty' };
  }
  if (bounds.max !== null && bounds.max !== undefined && value.length > bounds.max) {
    return { ok: false, reason: 'tooLong' };
  }
  return { ok: true, value };
}
