import { UUID_RE } from './uuid';

const SPAN_OPEN = /<span(?=[\s>])/gi;
// One attribute of a start tag, matched where the previous one ended.
const ATTRIBUTE = /\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;

/**
 * User ids @mentioned in editor HTML. A user mention is stored as
 * `<span data-type="mention" data-id="<userId>">`; issue and project mentions
 * use other `data-type`s. The HTML is client-authored, so an id says who the
 * author wants told, never that the person may be: callers must check access.
 */
export function mentionedUserIdsFromHtml(html: string): string[] {
  const ids = new Set<string>();
  SPAN_OPEN.lastIndex = 0;
  while (SPAN_OPEN.exec(html)) {
    const attrs = new Map<string, string>();
    let end = SPAN_OPEN.lastIndex;
    ATTRIBUTE.lastIndex = end;
    for (let m = ATTRIBUTE.exec(html); m; m = ATTRIBUTE.exec(html)) {
      attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
      end = ATTRIBUTE.lastIndex;
    }
    // Resume after the attributes: markup quoted inside one is not a tag.
    SPAN_OPEN.lastIndex = end;
    const id = attrs.get('data-id');
    if (attrs.get('data-type') === 'mention' && id && UUID_RE.test(id)) {
      ids.add(id.toLowerCase());
    }
  }
  return [...ids];
}

const ENTITIES: Record<string, string> = {
  '#39': "'",
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
};

/** Readable one-line excerpt of editor HTML, for emails and inbox rows. */
export function htmlExcerpt(html: string, maxLength: number): string {
  return html
    .replace(/<[^<>]*>/g, tag =>
      /^<\/?(?:span|a|strong|em|b|i|u|s|code|mark)\b/i.test(tag) ? '' : ' ',
    )
    .replace(/&(#39|[a-z]+);/gi, (match, name: string) => ENTITIES[name.toLowerCase()] ?? match)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
