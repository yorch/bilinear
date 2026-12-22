import { describe, expect, it } from 'vitest';
import { normalizeLinkHref } from './link-href';

describe('normalizeLinkHref', () => {
  it.each([
    ['example.org', 'https://example.org'],
    ['example.org:8080/a', 'https://example.org:8080/a'],
    ['localhost:3000', 'https://localhost:3000'],
    ['//example.org', 'https://example.org'],
    ['http://example.org', 'http://example.org'],
    ['mailto:a@example.org', 'mailto:a@example.org'],
    ['a@example.org', 'mailto:a@example.org'],
    ['/demo/docs', '/demo/docs'],
    ['#top', '#top'],
  ])('%s → %s', (input, href) => expect(normalizeLinkHref(input)).toBe(href));
});
