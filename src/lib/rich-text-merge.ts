/**
 * Three-way merge of rich text, one block (paragraph, list item, table row…) at a
 * time.
 *
 * For text written while the live document was out of reach: `mine` started from
 * `base`, and `theirs` is what the document holds now. It never drops text that
 * only one side has. A paragraph both sides rewrote is kept in both versions,
 * theirs first, because choosing one would lose the other's work. A list, quote or
 * table both sides changed is merged inside.
 */

/** Above this the exact table is not worth its memory, or a caller's request it. */
const MAX_TABLE_CELLS = 4_000_000;

/** An empty line is no landmark: it must not outweigh a block with something in it. */
const weightOf = (key: string) =>
  /^(?:<p[^<>]*><\/p>|\{"type":"paragraph"\})$/.test(key) ? 1 : 16;

/** A common subsequence as index pairs, in order: the best, unless the input is huge. */
function commonPairs(a: readonly string[], b: readonly string[]): Array<[number, number]> {
  if (a.length * b.length > MAX_TABLE_CELLS) {
    return firstPairs(a, b);
  }
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    const weight = weightOf(a[i]);
    for (let j = b.length - 1; j >= 0; j--) {
      lengths[i][j] =
        a[i] === b[j]
          ? lengths[i + 1][j + 1] + weight
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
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

// ─── Notations ──────────────────────────────────────────────────────────────
// A block is a string: the JSON of an editor node, or editor HTML.

interface Container {
  children: string[];
  /** What the opening part says, however it is written. */
  frame: string;
  /** Children have a place, not an order: the cells of a row. */
  isFixed?: boolean;
  kind: string;
  prefix: string;
  separator: string;
  /** Must be the same on all sides, or the parts do not fit together. */
  shape?: string;
  suffix: string;
}

interface Notation {
  isBlank: (block: string) => boolean;
  /** Null for what is only ever kept or replaced as a whole. */
  open: (block: string) => Container | null;
  text: (block: string) => string;
}

interface JsonBlock {
  attrs?: Record<string, unknown>;
  content?: JsonBlock[];
  type: string;
}

const JSON_CONTAINERS = new Set([
  'blockquote',
  'bulletList',
  'listItem',
  'orderedList',
  'table',
  'tableCell',
  'tableHeader',
  'tableRow',
  'taskItem',
  'taskList',
]);
const ITEM_KINDS = new Set(['li', 'listItem', 'taskItem']);

/** The number of columns; undefined for a table that cannot be merged by row. */
function tableShape(rows: Array<Array<{ colspan: number; rowspan: number }>>): string | undefined {
  const widths = new Set(rows.map(row => row.reduce((sum, cell) => sum + cell.colspan, 0)));
  return widths.size === 1 && rows.every(row => row.every(cell => cell.rowspan === 1))
    ? String([...widths][0])
    : undefined;
}

const JSON_NOTATION: Notation = {
  isBlank: block => /^\{"type":"paragraph"(?:,"attrs":\{[^{}]*\})?\}$/.test(block),
  open(block) {
    if (!block.startsWith('{')) {
      return null;
    }
    const { content = [], ...frame } = JSON.parse(block) as JsonBlock;
    if (!JSON_CONTAINERS.has(frame.type) || content.length === 0) {
      return null;
    }
    const shape =
      frame.type === 'table'
        ? tableShape(
            content.map(row =>
              (row.content ?? []).map(cell => ({
                colspan: Number(cell.attrs?.colspan ?? 1),
                rowspan: Number(cell.attrs?.rowspan ?? 1),
              })),
            ),
          )
        : '';
    if (shape === undefined) {
      return null;
    }
    const opening = JSON.stringify(frame);
    return {
      children: content.map(child => JSON.stringify(child)),
      frame: opening,
      isFixed: frame.type === 'tableRow',
      kind: frame.type,
      prefix: `${opening.slice(0, -1)},"content":[`,
      separator: ',',
      shape,
      suffix: ']}',
    };
  },
  text: block =>
    block.startsWith('{')
      ? Array.from(block.matchAll(/"text":"((?:[^"\\]|\\.)*)"/g), match => match[1]).join(' ')
      : block,
};

const HTML_NOTATION: Notation = {
  isBlank: block => /^<p(?: [^<>]*)?><\/p>$/i.test(block),
  open: openHtml,
  text: block => block.replace(TAG, ' ').replace(/\s+/g, ' ').trim(),
};

// ─── Comparing ──────────────────────────────────────────────────────────────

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

/** Whether two blocks are likely versions of one: 0 to 1, by the letter pairs they share. */
export function likeness(a: string, b: string): number {
  if (a === b) {
    return a ? 1 : 0;
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (short.length > 2 && long.includes(short)) {
    return 1;
  }
  const pairs = new Map<string, number>();
  for (let i = 1; i < a.length; i++) {
    const pair = a.slice(i - 1, i + 1);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 1; i < b.length; i++) {
    const pair = b.slice(i - 1, i + 1);
    const left = pairs.get(pair) ?? 0;
    if (left > 0) {
      pairs.set(pair, left - 1);
      shared++;
    }
  }
  return (2 * shared) / Math.max(1, a.length + b.length - 2);
}

const LIKE = 0.5;

/** Whether most of `old` still stands at the two ends of `next`, however much came between. */
function grewFrom(old: string, next: string): boolean {
  let head = 0;
  while (head < old.length && old[head] === next[head]) {
    head++;
  }
  let tail = 0;
  while (
    tail < Math.min(old.length, next.length) - head &&
    old.at(-1 - tail) === next.at(-1 - tail)
  ) {
    tail++;
  }
  return head + tail > old.length / 2;
}

/** Beyond this, blocks between two unchanged ones are not compared one by one. */
const MAX_COMPARED = 2_500;

export interface MergedBlock {
  block: string;
  /** Which of my blocks this is, or took the place of. */
  mine: number | null;
  /** The same for theirs. */
  theirs: number | null;
}

export interface MergeOptions {
  /** Which of my blocks holds my caret: an empty line there is kept. */
  caret?: number;
  /**
   * My copy of something others wrote and I never touched. If they have a newer
   * version, mine is out of date rather than another opinion.
   */
  isForeign?: (block: string) => boolean;
  /**
   * One paragraph with both changes, or null. Without this such paragraphs are kept
   * in both versions.
   */
  mergeText?: (base: string, mine: string, theirs: string) => string | null;
  /**
   * Which of their blocks others have their caret in: an empty line there is taken,
   * and nothing I merely saw is newer than what they are writing.
   */
  occupied?: ReadonlySet<number>;
  /**
   * Earlier versions of my blocks: where `theirs` still shows one of them, it is my
   * own older text and not someone else's edit.
   */
  superseded?: ReadonlySet<string>;
}

interface Side {
  blocks: readonly string[];
  /** The ones somebody is in at this moment. */
  isOccupied?: readonly boolean[];
  /** What to compare by. */
  keys: readonly string[];
}

const NOTHING: ReadonlySet<string> = new Set();

class Merger {
  private superseded: ReadonlySet<string>;
  private isForeign: (block: string) => boolean;

  constructor(
    private notation: Notation,
    private options: MergeOptions,
  ) {
    this.superseded = options.superseded ?? NOTHING;
    this.isForeign = options.isForeign ?? (() => false);
  }

  side(blocks: readonly string[]): Side {
    return { blocks, keys: blocks.map(block => this.key(block)) };
  }

  /** The same for two blocks that say the same but are written differently. */
  private key(block: string): string {
    if (this.notation !== HTML_NOTATION) {
      return block;
    }
    const container = this.notation.open(block);
    return container
      ? `${container.kind}(${container.frame})[${container.children.map(child => this.key(child)).join()}]`
      : block;
  }

  merge(base: Side, mine: Side, theirs: Side): MergedBlock[] {
    // Where neither side changed anything.
    const unchanged = (side: Side) =>
      new Map(this.versions(base, side).filter(([i, j]) => base.keys[i] === side.keys[j]));
    const mineAt = unchanged(mine);
    const theirsAt = unchanged(theirs);
    const out: MergedBlock[] = [];
    let b = 0;
    let m = 0;
    let t = 0;
    for (let i = 0; i <= base.keys.length; i++) {
      const isEnd = i === base.keys.length;
      const mi = isEnd ? mine.keys.length : mineAt.get(i);
      const ti = isEnd ? theirs.keys.length : theirsAt.get(i);
      if (mi === undefined || ti === undefined) {
        continue;
      }
      out.push(
        ...this.stretch(slice(base, b, i), slice(mine, m, mi), slice(theirs, t, ti)).map(
          merged => ({
            block: merged.block,
            mine: merged.mine === null ? null : merged.mine + m,
            theirs: merged.theirs === null ? null : merged.theirs + t,
          }),
        ),
      );
      if (!isEnd) {
        out.push({ block: theirs.blocks[ti], mine: mi, theirs: ti });
      }
      b = i + 1;
      m = mi + 1;
      t = ti + 1;
    }
    return out;
  }

  private stretch(base: Side, mine: Side, theirs: Side): MergedBlock[] {
    if (same(mine.keys, theirs.keys)) {
      return theirs.blocks.map((block, i) => ({ block, mine: i, theirs: i }));
    }
    // What was removed stays removed; the line I am in may be ahead of theirs.
    const mayBeAhead = mine.isOccupied?.some(Boolean) && theirs.keys.length === base.keys.length;
    if (same(mine.keys, base.keys) && !mayBeAhead) {
      const from = this.align(base, theirs);
      return theirs.blocks.map((block, i) => ({ block, mine: from[i], theirs: i }));
    }
    if (same(theirs.keys, base.keys) && !theirs.isOccupied?.some(Boolean)) {
      const from = this.align(base, mine);
      return mine.blocks.map((block, i) => ({ block, mine: i, theirs: from[i] }));
    }
    return this.union(base, mine, theirs);
  }

  /** For each block of `side` the block of `base` it is, or was made from; in order. */
  private align(base: Side, side: Side): Array<number | null> {
    const from: Array<number | null> = side.keys.map(() => null);
    const pairs = this.versions(base, side);
    let b = 0;
    let s = 0;
    for (const [bi, si] of [...pairs, [base.keys.length, side.keys.length] as const]) {
      // As many as there were: each is taken for a rewritten one.
      if (bi - b === si - s) {
        for (let k = 0; b + k < bi; k++) {
          from[s + k] = b + k;
        }
      }
      if (si < side.keys.length) {
        from[si] = bi;
      }
      b = bi + 1;
      s = si + 1;
    }
    return from;
  }

  /** Pairs of blocks that are the same or alike: the best in total, never crossing. */
  private versions(base: Side, side: Side): Array<[number, number]> {
    const shorter = Math.min(base.keys.length, side.keys.length);
    let head = 0;
    while (head < shorter && base.keys[head] === side.keys[head]) {
      head++;
    }
    let tail = 0;
    while (tail < shorter - head && base.keys.at(-1 - tail) === side.keys.at(-1 - tail)) {
      tail++;
    }
    const rows = base.keys.length - tail;
    const columns = side.keys.length - tail;
    return [
      ...Array.from({ length: head }, (_, i): [number, number] => [i, i]),
      ...this.versionsBetween(slice(base, head, rows), slice(side, head, columns)).map(
        ([i, j]): [number, number] => [i + head, j + head],
      ),
      ...Array.from({ length: tail }, (_, i): [number, number] => [rows + i, columns + i]),
    ];
  }

  private versionsBetween(base: Side, side: Side): Array<[number, number]> {
    const rows = base.keys.length;
    const columns = side.keys.length;
    if (rows * columns > MAX_COMPARED) {
      return commonPairs(base.keys, side.keys);
    }
    const { isBlank, text } = this.notation;
    const olds = base.blocks.map(text);
    const news = side.blocks.map(text);
    const gain = olds.map((old, i) =>
      news.map((next, j) => {
        if (base.keys[i] === side.keys[j]) {
          return isBlank(base.blocks[i]) ? 0.1 : 2;
        }
        const like = likeness(old, next);
        return like >= LIKE || this.shareParts(base.blocks[i], side.blocks[j])
          ? Math.max(like, LIKE)
          : 0;
      }),
    );
    const best = Array.from({ length: rows + 1 }, () => new Float64Array(columns + 1));
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = columns - 1; j >= 0; j--) {
        const paired = gain[i][j] && gain[i][j] + best[i + 1][j + 1];
        best[i][j] = Math.max(paired, best[i + 1][j], best[i][j + 1]);
      }
    }
    const pairs: Array<[number, number]> = [];
    for (let i = 0, j = 0; i < rows && j < columns; ) {
      if (gain[i][j] && best[i][j] === gain[i][j] + best[i + 1][j + 1]) {
        pairs.push([i++, j++]);
      } else if (best[i][j] === best[i + 1][j]) {
        i++;
      } else {
        j++;
      }
    }
    return pairs;
  }

  /** Whether half of the smaller of two lists (or tables, quotes) is in the other. */
  private shareParts(a: string, b: string): boolean {
    const [one, other] = [this.notation.open(a), this.notation.open(b)];
    if (!(one && other) || one.kind !== other.kind) {
      return false;
    }
    const parts = new Set(one.children.map(child => this.key(child)));
    const shared = other.children.filter(child => parts.has(this.key(child))).length;
    return shared > 0 && shared * 2 >= Math.min(one.children.length, other.children.length);
  }

  /** Both sides changed this stretch: everything either of them added, once. */
  private union(base: Side, mine: Side, theirs: Side): MergedBlock[] {
    const inBase = new Set(base.keys);
    const inMine = new Set(mine.keys);
    const inTheirs = new Set(theirs.keys);
    const { isBlank, text } = this.notation;
    const mineFrom = this.align(base, mine);
    const theirsFrom = this.align(base, theirs);
    const onlyMine = mine.keys.map(key => !(inTheirs.has(key) || inBase.has(key)));
    const onlyTheirs = theirs.keys.map(key => !(inMine.has(key) || inBase.has(key)));

    // An earlier version of my block may be stored without my knowing. All that such
    // a block says is in mine, so it is replaced even if it was not me who wrote it.
    // Not while its author is in it: then it is my copy that is behind, and having
    // seen the block before only means that they are at that point again.
    // With thousands of new blocks on both sides that is not looked for: then both stay.
    const isHuge = mine.keys.length * theirs.keys.length > MAX_TABLE_CELLS;
    const newer = isHuge
      ? new Map<number, number>()
      : this.newerVersions(mine, theirs, onlyMine, key => !inMine.has(key));
    const isMineOnce = theirs.keys.map((key, t) => {
      if (inMine.has(key)) {
        return false;
      }
      const isOlderMine = this.superseded.has(key) && !this.isForeign(theirs.blocks[t]);
      const origin = theirsFrom[t];
      const same = origin === null ? -1 : mineFrom.indexOf(origin);
      if (origin !== null && !newer.has(t) && mine.keys[same] === base.keys[origin]) {
        // I left that block alone, so mine goes and theirs has to stay; unless I am in
        // it, about to go on.
        return isOlderMine && !!mine.isOccupied?.[same];
      }
      if (isOlderMine) {
        return true;
      }
      const m = newer.get(t);
      return (
        m !== undefined &&
        (onlyTheirs[t] || this.superseded.has(key)) &&
        !(theirs.isOccupied?.[t] && this.isForeign(mine.blocks[m]))
      );
    });
    // Somebody is in it as it was, and it is not me who has another version of it.
    const isHeld = theirs.keys.map(
      (key, t) =>
        !!theirs.isOccupied?.[t] &&
        !(inMine.has(key) || onlyTheirs[t]) &&
        !mine.blocks.some(
          (block, m) =>
            onlyMine[m] &&
            theirsFrom[t] !== null &&
            mineFrom[m] === theirsFrom[t] &&
            !this.isForeign(block),
        ),
    );
    // And the other way round. `successor[m]` is their block that has all of mine.
    const taken = new Set<number>();
    const successor = mine.keys.map((key, m) => {
      if (isHuge || !onlyMine[m] || isBlank(mine.blocks[m])) {
        return null;
      }
      const isStale = this.isForeign(mine.blocks[m]);
      const words = isStale ? text(mine.blocks[m]) : '';
      const t = theirs.keys.findIndex(
        (theirKey, i) =>
          (onlyTheirs[i] || isHeld[i]) &&
          !(isMineOnce[i] || taken.has(i)) &&
          (extendsBlock(key, theirKey) ||
            (isStale &&
              // Where both are known to come from `base`, that says it, not the looks.
              (mineFrom[m] !== null && theirsFrom[i] !== null
                ? mineFrom[m] === theirsFrom[i]
                : grewFrom(words, text(theirs.blocks[i])) ||
                  likeness(words, text(theirs.blocks[i])) >= LIKE))),
      );
      if (t < 0) {
        return null;
      }
      taken.add(t);
      return t;
    });

    // A block one side left as it was in `base` and the other no longer has was
    // removed or rewritten by the other.
    const keptTheirs = indices(
      theirs.keys,
      (key, t) => inMine.has(key) || isMineOnce[t] || isHeld[t] || !inBase.has(key),
    );
    // Not the line I am writing, unless they have another version of just that one: it
    // may have come to say what a line in `base` once said.
    const isWriting = (m: number) =>
      !!mine.isOccupied?.[m] &&
      !this.isForeign(mine.blocks[m]) &&
      !theirs.keys.some(
        (key, t) =>
          mineFrom[m] !== null &&
          theirsFrom[t] === mineFrom[m] &&
          !(isMineOnce[t] || inMine.has(key)),
      );
    const keptMine = indices(
      mine.keys,
      (key, m) =>
        inTheirs.has(key) ||
        (inBase.has(key) ? !isBlank(mine.blocks[m]) && isWriting(m) : successor[m] === null),
    );

    // Where the two meet: the same block, my newer version of theirs, or one that
    // could be merged inside.
    const meetings: Array<{ block: string; m: number; t: number }> = [];
    const meet = (m: number, t: number, block: string) => {
      const later = meetings.findIndex(other => other.t > t);
      const at = later < 0 ? meetings.length : later;
      const previous = meetings[at - 1];
      // Never crossing another one.
      if (!(previous && (previous.t >= t || previous.m >= m)) && !(meetings[at]?.m <= m)) {
        meetings.splice(at, 0, { block, m, t });
      }
    };
    const meetWhereSame = (blank: boolean) => {
      const sameKind = (blocks: readonly string[]) => (i: number) => isBlank(blocks[i]) === blank;
      const ts = keptTheirs.filter(sameKind(theirs.blocks));
      const ms = keptMine.filter(sameKind(mine.blocks));
      for (const [t, m] of commonPairs(
        ts.map(i => theirs.keys[i]),
        ms.map(i => mine.keys[i]),
      )) {
        meet(ms[m], ts[t], theirs.blocks[ts[t]]);
      }
    };
    meetWhereSame(false);
    for (const t of keptTheirs) {
      if (isBlank(theirs.blocks[t]) || !(isMineOnce[t] || onlyTheirs[t])) {
        continue;
      }
      const origin = theirsFrom[t];
      const m = keptMine.find(
        i =>
          onlyMine[i] &&
          ((isMineOnce[t] && extendsBlock(theirs.keys[t], mine.keys[i])) ||
            (origin !== null && mineFrom[i] === origin)),
      );
      if (m === undefined) {
        continue;
      }
      const block = isMineOnce[t]
        ? mine.blocks[m]
        : origin !== null && this.inside(base.blocks[origin], mine.blocks[m], theirs.blocks[t]);
      if (block) {
        meet(m, t, block);
      }
    }

    // Empty lines last: they all look the same.
    meetWhereSame(true);
    const waitingMine = keptMine.filter(
      m =>
        !(isBlank(mine.blocks[m]) && inBase.has(mine.keys[m])) || meetings.some(at => at.m === m),
    );
    const waitingTheirs = [...keptTheirs];

    const out: MergedBlock[] = [];
    const rank = (from: Array<number | null>, i: number) => {
      for (let j = i; j >= 0; j--) {
        const origin = from[j];
        if (origin !== null) {
          return j === i ? origin : origin + 0.5;
        }
      }
      return -0.5;
    };
    let isMineLast = false;
    const emitMine = (m: number) => {
      out.push({ block: mine.blocks[m], mine: m, theirs: null });
      isMineLast = true;
    };
    const emitTheirs = (t: number) => {
      const replaced = successor.indexOf(t);
      const origin = theirsFrom[t];
      const m = replaced < 0 && origin !== null ? mineFrom.indexOf(origin) : replaced;
      out.push({
        block: theirs.blocks[t],
        mine: m < 0 || (m !== replaced && keptMine.includes(m)) ? null : m,
        theirs: t,
      });
      isMineLast = false;
    };
    for (const meeting of [...meetings, null]) {
      const endMine = meeting?.m ?? Number.POSITIVE_INFINITY;
      const endTheirs = meeting?.t ?? Number.POSITIVE_INFINITY;
      for (;;) {
        while (
          waitingTheirs.length &&
          waitingTheirs[0] < endTheirs &&
          isMineOnce[waitingTheirs[0]]
        ) {
          waitingTheirs.shift();
        }
        const m = waitingMine[0] < endMine ? waitingMine[0] : null;
        const t = waitingTheirs[0] < endTheirs ? waitingTheirs[0] : null;
        if (m === null && t === null) {
          break;
        }
        // By their place in `base`; what was added at the same place stays together.
        const order = m === null ? 1 : t === null ? -1 : rank(mineFrom, m) - rank(theirsFrom, t);
        if (m !== null && (order < 0 || (order === 0 && isMineLast))) {
          emitMine(m);
          waitingMine.shift();
        } else if (t !== null) {
          emitTheirs(t);
          waitingTheirs.shift();
        }
      }
      if (meeting) {
        out.push({ block: meeting.block, mine: meeting.m, theirs: meeting.t });
        isMineLast = meeting.block === mine.blocks[meeting.m] && isMineOnce[meeting.t];
        waitingMine.shift();
        waitingTheirs.shift();
      }
    }
    return out;
  }

  /**
   * For blocks of theirs the one of mine that is the same with more in it. Each of
   * mine counts for one block only, the closest: a line that was just begun is the
   * beginning of many. Mine that are out of date themselves do not count.
   */
  private newerVersions(
    mine: Side,
    theirs: Side,
    onlyMine: readonly boolean[],
    isCandidate: (key: string) => boolean,
  ): Map<number, number> {
    const newer = new Map<number, number>();
    for (const [m, key] of mine.keys.entries()) {
      if (
        !onlyMine[m] ||
        (this.isForeign(mine.blocks[m]) && theirs.keys.some(other => extendsBlock(key, other)))
      ) {
        continue;
      }
      let best = -1;
      for (const [t, other] of theirs.keys.entries()) {
        if (
          isCandidate(other) &&
          !newer.has(t) &&
          other.length > (theirs.keys[best]?.length ?? 0) &&
          extendsBlock(other, key)
        ) {
          best = t;
        }
      }
      if (best >= 0) {
        newer.set(best, m);
      }
    }
    return newer;
  }

  /** A block both sides changed, merged by its parts; null if that is not possible. */
  private inside(base: string, mine: string, theirs: string): string | null {
    const [b, m, t] = [base, mine, theirs].map(block => this.notation.open(block));
    if (!(b && m && t)) {
      return b || m || t ? null : (this.options.mergeText?.(base, mine, theirs) ?? null);
    }
    if (b.kind !== m.kind || b.kind !== t.kind) {
      return null;
    }
    if (b.shape !== m.shape || b.shape !== t.shape) {
      return null;
    }
    const outer = m.frame === b.frame ? t : t.frame === b.frame || t.frame === m.frame ? m : null;
    if (!outer) {
      return null;
    }
    let children: string[];
    if (b.isFixed) {
      if (b.children.length !== m.children.length || b.children.length !== t.children.length) {
        return null;
      }
      children = [];
      for (const [i, child] of b.children.entries()) {
        const mineKey = this.key(m.children[i]);
        const theirKey = this.key(t.children[i]);
        const merged =
          mineKey === this.key(child) || mineKey === theirKey
            ? t.children[i]
            : theirKey === this.key(child)
              ? m.children[i]
              : this.inside(child, m.children[i], t.children[i]);
        if (merged === null) {
          return null;
        }
        children.push(merged);
      }
    } else {
      children = this.merge(
        this.side(b.children),
        this.side(m.children),
        this.side(t.children),
      ).map(merged => merged.block);
    }
    // An item has to begin with a paragraph, and nothing may be left empty.
    if (
      children.length === 0 ||
      (ITEM_KINDS.has(b.kind) && !/^(?:<p\b|\{"type":"paragraph")/i.test(children[0]))
    ) {
      return null;
    }
    return outer.prefix + children.join(outer.separator) + outer.suffix;
  }
}

const slice = ({ blocks, isOccupied, keys }: Side, from: number, to: number): Side => ({
  blocks: blocks.slice(from, to),
  isOccupied: isOccupied?.slice(from, to),
  keys: keys.slice(from, to),
});

function indices(keys: readonly string[], keep: (key: string, i: number) => boolean): number[] {
  return Array.from(keys.keys()).filter(i => keep(keys[i], i));
}

function mergeWith(
  notation: Notation,
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  options: MergeOptions = {},
): MergedBlock[] {
  const merger = new Merger(notation, options);
  const theirSide = merger.side(theirs);
  // Empty lines all look the same, so one that somebody is in needs a name.
  const named = {
    ...theirSide,
    isOccupied: theirs.map((_, i) => !!options.occupied?.has(i)),
    keys: theirSide.keys.map((key, i) =>
      options.occupied?.has(i) && notation.isBlank(theirs[i]) ? `\0theirs${i}` : key,
    ),
  };
  const mineSide = { ...merger.side(mine), isOccupied: mine.map((_, i) => i === options.caret) };
  const merged = merger.merge(merger.side(base), mineSide, named);
  const { caret } = options;
  if (
    caret === undefined ||
    mine[caret] === undefined ||
    !notation.isBlank(mine[caret]) ||
    merged.some(block => block.mine === caret && notation.isBlank(block.block))
  ) {
    return merged;
  }
  const keys = mineSide.keys.with(caret, '\0mine');
  return merger.merge(merger.side(base), { ...mineSide, keys }, named);
}

/**
 * For editor nodes as JSON. All three sides must be serialised the same way. Says
 * for each block where it came from; `theirs` is in ascending order.
 */
export const mergeBlocks = (
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  options?: MergeOptions,
): MergedBlock[] => mergeWith(JSON_NOTATION, base, mine, theirs, options);

// ─── HTML ───────────────────────────────────────────────────────────────────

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

const attributesOf = (source: string) =>
  new Map(
    Array.from(source.matchAll(ATTRIBUTE), ([, name, double, single]): [string, string] => [
      name.toLowerCase(),
      double ?? single ?? '',
    ]),
  );
const ATTRIBUTE = /([a-z][a-z0-9-]*)(?:="([^"]*)"|='([^']*)')?/gi;
const BLOCK_START = /^<(?:blockquote|details|div|h[1-6]|hr|ol|p|pre|table|ul)\b/i;
const CONTAINER = /^<(blockquote|li|ol|table|td|th|tr|ul)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/i;
const TASK_LABEL = /^<label>(?:<input[^<>]*>|<\/?span>)*<\/label><div>/i;

/** Text directly in an item or cell is what the editor makes a paragraph of. */
function childBlocks(html: string): string[] {
  const blocks: string[] = [];
  let loose = '';
  const flush = () => {
    if (loose.trim()) {
      blocks.push(`<p>${loose.trim()}</p>`);
    }
    loose = '';
  };
  for (const part of splitHtmlBlocks(html)) {
    if (BLOCK_START.test(part)) {
      flush();
      blocks.push(part);
    } else {
      loose += part;
    }
  }
  flush();
  return blocks;
}

function openHtml(html: string): Container | null {
  const opening = CONTAINER.exec(html);
  if (!opening) {
    return null;
  }
  const tag = opening[1].toLowerCase();
  let prefix = opening[0];
  let suffix = `</${tag}>`;
  if (!html.toLowerCase().endsWith(suffix)) {
    return null;
  }
  let inner = html.slice(prefix.length, -suffix.length);
  const attributes = attributesOf(opening[2]);
  let frame = tag;
  let shape: string | undefined = '';
  if (tag === 'li' && attributes.get('data-type') === 'taskItem') {
    frame = `task:${attributes.get('data-checked') === 'true'}`;
    const label = TASK_LABEL.exec(inner);
    if (label && inner.endsWith('</div>')) {
      prefix += label[0];
      suffix = `</div>${suffix}`;
      inner = inner.slice(label[0].length, -'</div>'.length);
    }
  } else if (tag === 'ul' || tag === 'ol') {
    frame = `${tag}:${attributes.get('data-type') ?? attributes.get('start') ?? ''}`;
  } else if (tag === 'td' || tag === 'th') {
    frame = [...attributes]
      .filter(([name, value]) => !(value === '1' && /^(?:col|row)span$/.test(name)))
      .sort()
      .join(';');
  } else if (tag === 'table') {
    // Its style and `colgroup` follow from the cells.
    const body = /^((?:<colgroup>[\s\S]*?<\/colgroup>)?<tbody>)([\s\S]*)<\/tbody>$/i.exec(inner);
    if (body) {
      prefix += body[1];
      suffix = `</tbody>${suffix}`;
      inner = body[2];
    }
  }
  const isItem = tag === 'li' || tag === 'td' || tag === 'th' || tag === 'blockquote';
  const children = isItem ? childBlocks(inner) : splitHtmlBlocks(inner);
  const expected = { ol: /^<li\b/i, table: /^<tr\b/i, tr: /^<t[dh]\b/i, ul: /^<li\b/i }[
    tag as 'ol'
  ];
  if (children.length === 0 || (expected && !children.every(child => expected.test(child)))) {
    return null;
  }
  if (tag === 'table') {
    shape = tableShape(
      children.map(row =>
        splitHtmlBlocks(row.replace(/^<[^<>]*>|<\/tr>$/gi, '')).map(cell => {
          const spans = attributesOf(CONTAINER.exec(cell)?.[2] ?? '');
          return {
            colspan: Number(spans.get('colspan') ?? 1),
            rowspan: Number(spans.get('rowspan') ?? 1),
          };
        }),
      ),
    );
    if (shape === undefined) {
      return null;
    }
  }
  return {
    children,
    frame,
    isFixed: tag === 'tr',
    kind: attributes.get('data-type') ?? tag,
    prefix,
    separator: '',
    shape,
    suffix,
  };
}

/** Deeper than anybody writes. Each level is read again for every one around it. */
const MAX_DEPTH = 16;
const FLAT_HTML_NOTATION: Notation = { ...HTML_NOTATION, open: () => null };

function isTooDeep(html: string): boolean {
  let depth = 0;
  for (const [, close, tag] of html.matchAll(TAG)) {
    if (/^(?:blockquote|li|ol|table|td|th|tr|ul)$/i.test(tag)) {
      depth = Math.max(0, depth + (close ? -1 : 1));
      if (depth > MAX_DEPTH) {
        return true;
      }
    }
  }
  return false;
}

/** `mergeBlocks` for the HTML columns. */
export function mergeHtml(base: string, mine: string, theirs: string): string {
  if (theirs === base) {
    return mine;
  }
  return mergeWith(
    [base, mine, theirs].some(isTooDeep) ? FLAT_HTML_NOTATION : HTML_NOTATION,
    splitHtmlBlocks(base),
    splitHtmlBlocks(mine),
    splitHtmlBlocks(theirs),
  )
    .map(merged => merged.block)
    .join('');
}
