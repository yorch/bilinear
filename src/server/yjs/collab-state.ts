/**
 * Keeps stored collaborative state from resurrecting text that was replaced
 * behind its back.
 *
 * A description lives in two columns: the HTML everything reads, and the Yjs
 * state the collaborative editor loads. The editor writes both. An API call, an
 * integration or an automation writes only the HTML, and the next collaborative
 * session would then load the old state and save it over the new text.
 *
 * So the state is stored with a hash of the HTML it was last known to agree
 * with. On load, HTML that matches neither that hash nor the state's own content
 * was written by someone else, and the state is dropped; the client then seeds
 * the empty document from the HTML. Comparing with the content as well is what
 * lets text typed but not yet saved to the HTML column survive.
 */

import { createHash } from 'node:crypto';
import * as Y from 'yjs';

/** The Yjs fragment TipTap's Collaboration extension binds to. */
const FRAGMENT = 'default';

// Envelope: magic, format version, sha256 of the HTML, Yjs update. States from
// before the envelope are bare updates, which cannot start with these bytes: as
// a client count they overflow what Yjs can decode.
const MAGIC = Buffer.alloc(8, 0xff);
const VERSION = 1;
const HASH_BYTES = 32;
const HEADER_BYTES = MAGIC.length + 1 + HASH_BYTES;

export function hashHtml(html: string | null | undefined): string {
  return sha256(html ?? '');
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function packState(update: Uint8Array, htmlHash: string): Buffer<ArrayBuffer> {
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), Buffer.from(htmlHash, 'hex'), update]);
}

/** `htmlHash` is null for a state stored before the envelope existed. */
export function unpackState(bytes: Uint8Array): { htmlHash: string | null; update: Uint8Array } {
  const buffer = Buffer.from(bytes);
  if (buffer.length < HEADER_BYTES || !buffer.subarray(0, MAGIC.length).equals(MAGIC)) {
    return { htmlHash: null, update: buffer };
  }
  if (buffer[MAGIC.length] !== VERSION) {
    throw new Error(`Unknown collab state version: ${buffer[MAGIC.length]}`);
  }
  return {
    htmlHash: buffer.subarray(MAGIC.length + 1, HEADER_BYTES).toString('hex'),
    update: buffer.subarray(HEADER_BYTES),
  };
}

// ─── Content fingerprints ───────────────────────────────────────────────────
// Text without whitespace, plus what the non-text nodes carry. Formatting is
// ignored: the two renderings only have to be recognisable as the same content.

class Fingerprint {
  private text: string[] = [];
  private values = new Set<string>();

  addText(text: string) {
    this.text.push(text.replace(/\s+/g, ''));
  }

  addValue(kind: string, value: unknown) {
    if (value !== null && value !== undefined && value !== '') {
      this.values.add(`${kind}=${String(value)}`);
    }
  }

  /** Whether this has text that `other` lacks or differs from, or a value it lacks. */
  addsTo(other: Fingerprint): boolean {
    return this.text.join('') !== other.text.join('') || !this.values.isSubsetOf(other.values);
  }

  digest(): string {
    return sha256(JSON.stringify([this.text.join(''), [...this.values].sort()]));
  }
}

/** Yjs node name -> the attribute that is its content. */
const NODE_VALUES: Record<string, string> = {
  embed: 'url',
  image: 'src',
  issueMention: 'id',
  mention: 'id',
  mermaid: 'code',
  projectMention: 'id',
  unsupported: 'html',
};

function readDoc(doc: Y.Doc): Fingerprint {
  const out = new Fingerprint();
  // By shape, not `instanceof`: Yjs ships ESM and CJS builds, and a document
  // Hocuspocus created may come from the other one.
  const visit = (node: Partial<Y.XmlText & Y.XmlElement>) => {
    if (node.toDelta) {
      for (const { attributes, insert } of node.toDelta()) {
        if (typeof insert === 'string') {
          out.addText(insert);
        }
        out.addValue('href', attributes?.link?.href);
      }
      return;
    }
    const attribute = NODE_VALUES[node.nodeName ?? ''];
    if (attribute) {
      out.addValue(attribute, node.getAttribute?.(attribute));
    }
    if (node.nodeName === 'taskItem' && String(node.getAttribute?.('checked')) === 'true') {
      out.addText('[x]');
    }
    for (const child of node.toArray?.() ?? []) {
      visit(child as Partial<Y.XmlText & Y.XmlElement>);
    }
  };
  visit(doc.getXmlFragment(FRAGMENT) as Partial<Y.XmlText & Y.XmlElement>);
  return out;
}

export function fingerprintDoc(doc: Y.Doc): string {
  return readDoc(doc).digest();
}

// No bare `<` inside a tag: without that, text full of them takes quadratic time.
const TAG = /<(\/?)([a-z][a-z0-9-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
// The lookbehind starts a name only where one begins, for the same reason.
const ATTRIBUTE = /(?<![^\s"'<>/=])([^\s"'<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

function decode(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (match, dec, hex, name) => {
    if (name) {
      return ENTITIES[name.toLowerCase()] ?? match;
    }
    const code = Number.parseInt(dec ?? hex, dec ? 10 : 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function readHtml(html: string | null | undefined): Fingerprint {
  const out = new Fingerprint();
  const source = html ?? '';
  let from = 0;
  // A mention renders its label as text; in Yjs the label is an attribute.
  let mentionDepth = 0;
  const text = (to: number) => {
    if (mentionDepth === 0) {
      out.addText(decode(source.slice(from, to)));
    }
  };
  for (const match of source.matchAll(TAG)) {
    text(match.index);
    from = match.index + match[0].length;
    const tag = match[2].toLowerCase();
    if (match[1]) {
      if (tag === 'span' && mentionDepth > 0) {
        mentionDepth -= 1;
      }
      continue;
    }
    const attrs = new Map<string, string>();
    for (const [, name, double, single, bare] of match[3].matchAll(ATTRIBUTE)) {
      attrs.set(name.toLowerCase(), decode(double ?? single ?? bare ?? ''));
    }
    const type = attrs.get('data-type') ?? '';
    if (tag === 'span' && (mentionDepth > 0 || /^(?:mention|\w+Mention)$/.test(type))) {
      if (mentionDepth === 0) {
        out.addValue('id', attrs.get('data-id'));
      }
      mentionDepth += 1;
    } else if (tag === 'a') {
      out.addValue('href', attrs.get('href'));
    } else if (tag === 'img') {
      out.addValue('src', attrs.get('src'));
    } else if (type === 'mermaid') {
      out.addValue('code', attrs.get('data-code'));
    } else if (type === 'embed') {
      out.addValue('url', attrs.get('data-url'));
    } else if (type === 'unsupported') {
      out.addValue('html', attrs.get('data-html'));
    } else if (tag === 'li' && attrs.get('data-checked') === 'true') {
      out.addText('[x]');
    }
  }
  text(source.length);
  return out;
}

/**
 * The same digest for editor HTML. A missed match (HTML the editor would
 * normalise further) is harmless where the contents agree anyway.
 */
export function fingerprintHtml(html: string | null | undefined): string {
  return readHtml(html).digest();
}

/**
 * Whether the document was edited after the HTML was last saved. A document that
 * only lacks something the HTML has (an attribute the editor does not support,
 * dropped when it was filled from the HTML) was not.
 */
export function isAheadOf(doc: Y.Doc, html: string | null | undefined): boolean {
  return readDoc(doc).addsTo(readHtml(html));
}

/** How many past contents of an open document are remembered. */
const MAX_RECENT = 500;

/**
 * What an open document knows about the HTML column. The editor saves the HTML
 * on blur and may go on typing before the state is next stored, so the column
 * is recognised as this session's own work if it matches any recent content.
 */
export class HtmlBaseline {
  private recent = new Set<string>();

  constructor(private htmlHash: string) {}

  noteContent(doc: Y.Doc): void {
    const fingerprint = fingerprintDoc(doc);
    this.recent.delete(fingerprint);
    this.recent.add(fingerprint);
    if (this.recent.size > MAX_RECENT) {
      const [oldest] = this.recent;
      this.recent.delete(oldest);
    }
  }

  /** The hash to store with the state, given what the column holds now. */
  settle(html: string | null | undefined): string {
    if (this.recent.has(fingerprintHtml(html))) {
      this.htmlHash = hashHtml(html);
    }
    return this.htmlHash;
  }

  /** Whether the column holds this session's own work, or what it started from. */
  owns(html: string | null | undefined): boolean {
    return this.settle(html) === hashHtml(html);
  }
}

/**
 * The update to load into `doc`'s room, or null when the HTML was replaced
 * since and the room must start empty.
 */
export function usableState(
  stored: Uint8Array | null | undefined,
  html: string | null | undefined,
): Uint8Array | null {
  if (!stored || stored.length === 0) {
    return null;
  }
  const { htmlHash, update } = unpackState(stored);
  if (htmlHash === null || htmlHash === hashHtml(html)) {
    return update;
  }
  const doc = new Y.Doc();
  Y.applyUpdate(doc, update);
  const matches = fingerprintDoc(doc) === fingerprintHtml(html);
  doc.destroy();
  return matches ? update : null;
}
