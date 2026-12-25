/**
 * What may leave the browser. Real URLs carry sign-in codes, e-mail addresses,
 * invitation tokens and workspace names, and page titles carry issue titles, so
 * neither is ever sent: a page is reported as its route pattern.
 */

type RouteParams = Record<string, string | string[] | undefined>;

/** Reported when a route parameter can't be found in the path it came from. */
export const UNKNOWN_ROUTE = '/(unknown)';

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * `/acme/issue/ENG-1` → `/[workspace]/issue/[id]`. Each parameter replaces its
 * leftmost unreplaced match, so a workspace called "issue" does not eat the
 * route's own segment. If one has no match, the whole path is withheld.
 */
export function routePattern(pathname: string, params: RouteParams): string {
  const segments = pathname.split('/').map(decode);
  const replaced = new Set<number>();
  for (const [name, value] of Object.entries(params)) {
    for (const part of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      const at = segments.findIndex((s, i) => !replaced.has(i) && s === decode(part));
      if (at === -1) {
        return UNKNOWN_ROUTE;
      }
      segments[at] = `[${name}]`;
      replaced.add(at);
    }
  }
  return segments.join('/');
}

const CAMPAIGN_PARAMS = [
  'gclid',
  'utm_campaign',
  'utm_content',
  'utm_medium',
  'utm_source',
  'utm_term',
];

/** The campaign part of a query string, which is the only part ever reported. */
export function campaignQuery(search: string): string {
  const from = new URLSearchParams(search);
  const kept = new URLSearchParams();
  for (const name of CAMPAIGN_PARAMS) {
    const value = from.get(name);
    if (value) {
      kept.set(name, value);
    }
  }
  const query = kept.toString();
  return query && `?${query}`;
}

/** The site a visitor came from, without the page. Empty for our own pages. */
export function referrerOrigin(referrer: string, ownOrigin: string): string {
  try {
    const { origin } = new URL(referrer);
    return origin === ownOrigin || origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** The browser says not to: Global Privacy Control or Do Not Track. */
export function trackingRefused(): boolean {
  const nav = navigator as Navigator & { globalPrivacyControl?: boolean };
  return nav.globalPrivacyControl === true || nav.doNotTrack === '1';
}

/**
 * Attributes a session replay needs to look right. All others are blanked,
 * because labels, tooltips, links, placeholders and image addresses repeat the
 * text that the replay masks.
 */
const REPLAY_ATTRIBUTES = new Set([
  'class',
  'cx',
  'cy',
  'd',
  'dir',
  'disabled',
  'fill',
  'height',
  'hidden',
  'points',
  'r',
  'rel',
  'role',
  'rx',
  'ry',
  'stroke',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-width',
  'style',
  'transform',
  'type',
  'viewbox',
  'width',
  'x',
  'x1',
  'x2',
  'xmlns',
  'y',
  'y1',
  'y2',
  // The recorder's own: a stylesheet's rules.
  '_csstext',
]);
const REPLAY_ATTRIBUTE_PREFIX =
  /^(rr_|data-(accent|active|align|checked|closed|disabled|open|orientation|side|size|slot|state|variant)$)/;

export function maskReplayAttribute(name: string, value: string): string {
  const key = name.toLowerCase();
  return REPLAY_ATTRIBUTES.has(key) || REPLAY_ATTRIBUTE_PREFIX.test(key) ? value : '';
}
