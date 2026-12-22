const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;
const EMAIL = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/;

/**
 * The address as typed, made absolute. A bare `example.org` would otherwise be
 * read as a page inside the app. Paths and fragments (`/docs`, `#top`) are kept.
 */
export function normalizeLinkHref(input: string): string {
  const href = input.trim();
  if (!href || /^[/#?.]/.test(href)) {
    return href.startsWith('//') ? `https:${href}` : href;
  }
  if (HAS_SCHEME.test(href)) {
    return href;
  }
  return EMAIL.test(href) ? `mailto:${href}` : `https://${href}`;
}
