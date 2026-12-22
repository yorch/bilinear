/** Bringing the text of one editor into another document, caret included. */

import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { likeness, type MergedBlock, mergeBlocks } from '@/lib/rich-text-merge';
import { type CollabRoom, collabFragment } from './collab-connection';

/** Top-level blocks in a form that compares across editor instances. */
export const blocksOf = (doc: ProseMirrorNode) =>
  doc.content.content.map(node => JSON.stringify(node.toJSON()));

/**
 * How much to remember, in characters of JSON; beyond that the oldest go. By size, not
 * by number: each key typed into a long list makes another version of all of it.
 */
const MAX_REMEMBERED = 20_000_000;

/** The blocks an editor has shown, at every level, and which of them were typed in it. */
export class BlockHistory {
  /** Whether it was typed here. Oldest first. */
  private seen = new Map<ProseMirrorNode, boolean>();
  private sizes = new WeakMap<ProseMirrorNode, number>();
  private total = 0;

  note(doc: ProseMirrorNode, isOwn: boolean): void {
    doc.descendants(node => {
      // What is inside an unchanged block is unchanged too.
      if (node.isInline || this.seen.has(node)) {
        return false;
      }
      this.seen.set(node, isOwn);
      this.total += this.sizeOf(node);
      return !node.isTextblock;
    });
    if (this.total > MAX_REMEMBERED) {
      this.forgetOldest(doc);
    }
  }

  /** Half of it, so that it is not done for every key; but nothing that `doc` holds. */
  private forgetOldest(doc: ProseMirrorNode): void {
    const current = new Set<ProseMirrorNode>();
    doc.descendants(node => {
      current.add(node);
      return !node.isTextblock;
    });
    for (const node of this.seen.keys()) {
      if (this.total <= MAX_REMEMBERED / 2) {
        break;
      }
      if (!current.has(node)) {
        this.seen.delete(node);
        this.total -= this.sizeOf(node);
      }
    }
  }

  /** About the length of its JSON. */
  private sizeOf(node: ProseMirrorNode): number {
    let size = this.sizes.get(node);
    if (size === undefined) {
      size = 50 + (node.isTextblock ? node.nodeSize : 0);
      if (!node.isTextblock) {
        for (const child of node.content.content) {
          size += this.sizeOf(child);
        }
      }
      this.sizes.set(node, size);
    }
    return size;
  }

  mergeOptions() {
    const own = new Set<string>();
    const superseded = new Set<string>();
    for (const [node, isOwn] of this.seen) {
      const json = JSON.stringify(node.toJSON());
      superseded.add(json);
      if (isOwn) {
        own.add(json);
      }
    }
    return { isForeign: (block: string) => !own.has(block), superseded };
  }
}

/**
 * For typing that started moments ago, on a text that was already a little old: my
 * change goes into their version of the paragraph, as it would have in the room. Null
 * where the two changes overlap.
 */
export const mergeTyping =
  (schema: Schema) =>
  (...versions: [base: string, mine: string, theirs: string]): string | null => {
    const [base, mine, theirs] = versions.map(block => schema.nodeFromJSON(JSON.parse(block)));
    if (!(base.isTextblock && base.sameMarkup(mine) && base.sameMarkup(theirs))) {
      return null;
    }
    const my = changeOf(base, mine);
    const their = changeOf(base, theirs);
    if (!(my && their) || (my.from < their.to && their.from < my.to)) {
      return null;
    }
    // Where both only added something, theirs comes first.
    const shift = my.from >= their.to ? their.end - their.to : 0;
    try {
      const merged = theirs.replace(my.from + shift, my.to + shift, mine.slice(my.from, my.end));
      merged.check();
      return JSON.stringify(merged.toJSON());
    } catch {
      return null;
    }
  };

/** What is different in `next`: `from`-`to` of `old` is `from`-`end` there. */
function changeOf(old: ProseMirrorNode, next: ProseMirrorNode) {
  const from = old.content.findDiffStart(next.content);
  const last = old.content.findDiffEnd(next.content);
  if (from === null || !last) {
    return null;
  }
  // Repeated letters make the two overlap.
  const overlap = Math.max(0, from - Math.min(last.a, last.b));
  return { end: last.b + overlap, from, to: last.a + overlap };
}

/**
 * The blocks of the room that others are writing in: where their caret is, and where
 * they last added something. A caret is announced after the text it moved through, so
 * for a moment a line somebody just began seems to be nobody's.
 */
export function occupiedBlocks({ doc, provider }: CollabRoom): Set<number> {
  const fragment = collabFragment(doc);
  const blocks = fragment.toArray();
  const occupied = new Set<number>();
  const add = (from: Y.AbstractType<unknown> | null) => {
    let type = from;
    while (type && type.parent !== fragment) {
      type = type.parent as Y.AbstractType<unknown> | null;
    }
    const index = blocks.indexOf(type as Y.XmlElement);
    if (index >= 0) {
      occupied.add(index);
    }
  };
  for (const [client, state] of provider.awareness?.getStates() ?? []) {
    if (client === doc.clientID) {
      continue;
    }
    const last = doc.store.clients.get(client)?.at(-1);
    if (last instanceof Y.Item) {
      add(
        last.content instanceof Y.ContentType
          ? last.content.type
          : (last.parent as Y.AbstractType<unknown> | null),
      );
    }
    const head = (state as { cursor?: { head?: unknown } | null }).cursor?.head;
    if (!head) {
      continue;
    }
    const at = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(head),
      doc,
    );
    add((at?.type ?? null) as Y.AbstractType<unknown> | null);
  }
  return occupied;
}

/**
 * Turns the room's document, which holds `theirs`, into `next`. Only blocks that
 * differ are touched: others may be typing in the rest at this moment.
 */
export function writeMerged(
  { doc }: CollabRoom,
  theirs: ProseMirrorNode,
  next: ProseMirrorNode,
  merged: readonly MergedBlock[],
): void {
  const fragment = collabFragment(doc);
  const meta = () => ({ isOMark: new Map(), mapping: new Map() });
  doc.transact(() => {
    if (next.childCount !== merged.length || theirs.childCount !== fragment.length) {
      updateYFragment(doc, fragment, next, meta());
      return;
    }
    const kept = new Set(merged.map(block => block.theirs));
    for (let i = theirs.childCount - 1; i >= 0; i--) {
      if (!kept.has(i)) {
        fragment.delete(i, 1);
      }
    }
    next.forEach((node, _offset, i) => {
      const from = merged[i].theirs;
      if (from !== null && theirs.child(from).eq(node)) {
        return;
      }
      let element = from === null ? null : (fragment.get(i) as Y.XmlElement);
      if (element && element.nodeName !== node.type.name) {
        fragment.delete(i, 1);
        element = null;
      }
      if (!element) {
        element = new Y.XmlElement(node.type.name);
        fragment.insert(i, [element]);
      }
      updateYFragment(doc, element, node, meta());
    });
  });
}

/** The document the room holds. */
export const roomDocument = ({ doc }: CollabRoom, schema: Schema) =>
  yXmlFragmentToProseMirrorRootNode(collabFragment(doc), schema);

/** Whether these types, or what is in them, need a newer version of `schema`. */
export function holdsUnknown(types: Iterable<unknown>, schema: Schema): boolean {
  for (const type of types) {
    if (type instanceof Y.XmlText) {
      for (const { attributes } of type.toDelta()) {
        // A mark that may overlap itself is stored as `name--hash`.
        if (
          Object.keys(attributes ?? {}).some(mark => !schema.marks[mark.replace(/--.{8}$/, '')])
        ) {
          return true;
        }
      }
    } else if (type instanceof Y.XmlFragment) {
      if (type instanceof Y.XmlElement && !schema.nodes[type.nodeName]) {
        return true;
      }
      if (holdsUnknown(type.toArray(), schema)) {
        return true;
      }
    }
  }
  return false;
}

/** `blocks` for a text that was replaced, not merged. */
export function followedBlocks(old: ProseMirrorNode, next: ProseMirrorNode): MergedBlock[] {
  const blocks = blocksOf(old);
  return mergeBlocks(blocks, blocks, blocksOf(next));
}

/**
 * Where a caret at `pos` in `old` belongs in `next`, made of `blocks` (whose `mine`
 * are the blocks of `old`): at the same letter of the same paragraph.
 */
export function mapCaret(
  old: ProseMirrorNode,
  next: ProseMirrorNode,
  blocks: readonly MergedBlock[],
  pos: number,
): number {
  const $pos = old.resolve(pos);
  const index = Math.min($pos.index(0), old.childCount - 1);
  if (index < 0 || next.childCount !== blocks.length) {
    return Math.min(pos, next.content.size);
  }
  const at = blocks.findIndex(block => block.mine === index);
  if (at < 0) {
    // The block is gone: the end of the one before it.
    let before = -1;
    for (const [i, { mine }] of blocks.entries()) {
      if (mine !== null && mine < index) {
        before = i;
      }
    }
    return before < 0 ? 0 : startOf(next, before) + next.child(before).nodeSize - 1;
  }
  const from = { node: old.child(index), start: startOf(old, index) };
  const to = { node: next.child(at), start: startOf(next, at) };
  if (from.node.eq(to.node) || !$pos.parent.isTextblock) {
    return to.start + Math.min(pos - from.start, to.node.nodeSize);
  }

  const lines = textblocks(from);
  const candidates = textblocks(to);
  const line = lines.findIndex(({ node }) => node === $pos.parent);
  const { node } = lines[line];
  const same = candidates.filter(other => other.node.eq(node));
  const nth = lines.slice(0, line).filter(other => other.node.eq(node)).length;
  let target = same[Math.min(nth, same.length - 1)];
  if (!target) {
    let best = -1;
    for (const [i, candidate] of candidates.entries()) {
      // In doubt, the one at the same place.
      const score =
        likeness(node.textContent, candidate.node.textContent) - Math.abs(i - line) / 1_000;
      if (score > best || !target) {
        best = score;
        target = candidate;
      }
    }
  }
  if (!target) {
    return to.start + Math.min(pos - from.start, to.node.nodeSize);
  }
  return target.start + 1 + mapOffset(node, target.node, $pos.parentOffset);
}

function mapOffset(old: ProseMirrorNode, next: ProseMirrorNode, offset: number): number {
  const first = old.content.findDiffStart(next.content);
  if (first === null || offset <= first) {
    return offset;
  }
  const last = old.content.findDiffEnd(next.content);
  const size = next.content.size;
  if (last && offset >= last.a) {
    return Math.max(first, size - (old.content.size - offset));
  }
  return Math.min(offset, size);
}

const startOf = (doc: ProseMirrorNode, index: number) => {
  let start = 0;
  for (let i = 0; i < index; i++) {
    start += doc.child(i).nodeSize;
  }
  return start;
};

/** With the position before each of them. */
function textblocks(block: { node: ProseMirrorNode; start: number }) {
  if (block.node.isTextblock) {
    return [block];
  }
  const found: Array<typeof block> = [];
  block.node.descendants((node, offset) => {
    if (node.isTextblock) {
      found.push({ node, start: block.start + 1 + offset });
    }
    return !node.isTextblock;
  });
  return found;
}
