/**
 * Three-way merge of rich text, one top-level block (paragraph, list, table…)
 * at a time.
 *
 * For text written while the live document was out of reach: `mine` started from
 * `base`, and `theirs` is what the document holds now. It never drops text that
 * only one side has. A block both sides rewrote is kept in both versions, theirs
 * first, because choosing one would lose the other's work.
 */

/** Above this the exact table is not worth its memory, or a caller's request it. */
const MAX_TABLE_CELLS = 4_000_000;

/** A common subsequence as index pairs, in order: the longest, unless the input is huge. */
function commonPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  if (a.length * b.length > MAX_TABLE_CELLS) {
    return firstPairs(a, b);
  }
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] =
        a[i] === b[j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      pairs.push([i++, j++]);
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

function firstPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  const at = new Map<string, number>();
  for (let j = b.length - 1; j >= 0; j--) {
    at.set(b[j], j);
  }
  const pairs: Array<[number, number]> = [];
  let next = 0;
  for (let i = 0; i < a.length; i++) {
    const j = b[next] === a[i] ? next : at.get(a[i]);
    if (j !== undefined && j >= next) {
      pairs.push([i, j]);
      next = j + 1;
    }
  }
  return pairs;
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((block, i) => block === b[i]);

/** Whether `next` is `old` with something typed into one place of it. */
function extendsBlock(old: string, next: string): boolean {
  if (next.length <= old.length) {
    return false;
  }
  let head = 0;
  while (head < old.length && old[head] === next[head]) {
    head++;
  }
  return next.endsWith(old.slice(head));
}

/** Both sides changed this stretch: everything either of them added, once. */
function union(
  base: ReadonlySet<string>,
  mine: readonly string[],
  theirs: readonly string[],
  superseded: ReadonlySet<string>,
): string[] {
  const inMine = new Set(mine);
  const inTheirs = new Set(theirs);
  // An earlier version of my block may be stored without my knowing. All that such
  // a block says is in mine, so it is replaced even if it was not me who wrote it.
  const isMineOnce = (b: string) =>
    !inMine.has(b) &&
    (superseded.has(b) || (!base.has(b) && mine.some(m => !base.has(m) && extendsBlock(b, m))));
  // A block one side left as it was in `base` and the other no longer has was
  // removed or rewritten by the other.
  const keptTheirs = theirs.filter(b => inMine.has(b) || isMineOnce(b) || !base.has(b));
  const keptMine = mine.filter(b => inTheirs.has(b) || !base.has(b));
  const out: string[] = [];
  let i = 0;
  let j = 0;
  for (const [t, m] of [
    ...commonPairs(keptTheirs, keptMine),
    [keptTheirs.length, keptMine.length] as [number, number],
  ]) {
    const theirGap = keptTheirs.slice(i, t);
    // My text takes the place of its older version.
    const old = theirGap.findIndex(isMineOnce);
    const before = old < 0 ? theirGap : theirGap.slice(0, old);
    const after = old < 0 ? [] : theirGap.slice(old).filter(b => !isMineOnce(b));
    out.push(...before, ...keptMine.slice(j, m), ...after);
    if (t < keptTheirs.length) {
      out.push(keptTheirs[t]);
    }
    i = t + 1;
    j = m + 1;
  }
  return out;
}

/**
 * Blocks are compared as strings, so all three sides must be serialised the same
 * way. `superseded` holds earlier versions of my blocks: where `theirs` still
 * shows one of them, it is my own older text and not someone else's edit.
 */
export function mergeBlocks(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  superseded: ReadonlySet<string> = new Set(),
): string[] {
  const mineAt = new Map(commonPairs(base, mine));
  const theirsAt = new Map(commonPairs(base, theirs));
  const out: string[] = [];
  let b = 0;
  let m = 0;
  let t = 0;
  for (let i = 0; i <= base.length; i++) {
    const mi = i === base.length ? mine.length : mineAt.get(i);
    const ti = i === base.length ? theirs.length : theirsAt.get(i);
    if (mi === undefined || ti === undefined) {
      continue;
    }
    const baseChunk = base.slice(b, i);
    const mineChunk = mine.slice(m, mi);
    const theirsChunk = theirs.slice(t, ti);
    if (same(mineChunk, baseChunk) || same(mineChunk, theirsChunk)) {
      out.push(...theirsChunk);
    } else if (same(theirsChunk, baseChunk)) {
      out.push(...mineChunk);
    } else {
      out.push(...union(new Set(baseChunk), mineChunk, theirsChunk, superseded));
    }
    if (i < base.length) {
      out.push(base[i]);
    }
    b = i + 1;
    m = mi + 1;
    t = ti + 1;
  }
  return out;
}

// No bare `<` inside a tag: without that, text full of them takes quadratic time.
const TAG = /<(\/?)([a-z][a-z0-9-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
const VOID_TAGS = new Set(['br', 'col', 'hr', 'img', 'input', 'wbr']);

/** Splits editor HTML into its top-level elements (and any loose text between them). */
export function splitHtmlBlocks(html: string): string[] {
  const blocks: string[] = [];
  let depth = 0;
  let start = 0;
  const push = (end: number) => {
    const block = html.slice(start, end);
    if (block.trim()) {
      blocks.push(block);
    }
    start = end;
  };
  for (const match of html.matchAll(TAG)) {
    const end = match.index + match[0].length;
    if (match[1]) {
      depth = Math.max(0, depth - 1);
    } else {
      if (depth === 0) {
        push(match.index);
      }
      if (!VOID_TAGS.has(match[2].toLowerCase()) && !match[3].endsWith('/')) {
        depth++;
        continue;
      }
    }
    if (depth === 0) {
      push(end);
    }
  }
  push(html.length);
  return blocks;
}

/** `mergeBlocks` for the HTML columns. */
export function mergeHtml(base: string, mine: string, theirs: string): string {
  if (theirs === base) {
    return mine;
  }
  return mergeBlocks(splitHtmlBlocks(base), splitHtmlBlocks(mine), splitHtmlBlocks(theirs)).join(
    '',
  );
}
