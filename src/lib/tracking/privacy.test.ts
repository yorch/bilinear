import { describe, expect, it } from 'vitest';
import {
  campaignQuery,
  maskReplayAttribute,
  referrerOrigin,
  routePattern,
  UNKNOWN_ROUTE,
} from './privacy';

describe('routePattern', () => {
  it('names the parameters instead of their values', () => {
    expect(routePattern('/acme/issue/ENG-1', { id: 'ENG-1', workspace: 'acme' })).toBe(
      '/[workspace]/issue/[id]',
    );
    expect(routePattern('/invite/s3cret', { token: 's3cret' })).toBe('/invite/[token]');
    expect(routePattern('/login', {})).toBe('/login');
  });

  it('replaces the leftmost match when a value repeats a route segment', () => {
    expect(routePattern('/issue/issue/ENG-1', { id: 'ENG-1', workspace: 'issue' })).toBe(
      '/[workspace]/issue/[id]',
    );
  });

  it('matches encoded and catch-all values', () => {
    expect(routePattern('/caf%C3%A9/a/b', { missing: ['a', 'b'], workspace: 'café' })).toBe(
      '/[workspace]/[missing]/[missing]',
    );
  });

  it('withholds the path when a parameter is not in it', () => {
    expect(routePattern('/acme/issue/ENG-1', { id: 'ENG-2', workspace: 'acme' })).toBe(
      UNKNOWN_ROUTE,
    );
  });
});

describe('campaignQuery', () => {
  it('keeps campaign parameters and drops sign-in ones', () => {
    expect(campaignQuery('?email=a%40b.co&code=123456&utm_source=news&next=%2Facme')).toBe(
      '?utm_source=news',
    );
    expect(campaignQuery('?code=123456')).toBe('');
  });
});

describe('referrerOrigin', () => {
  it('reports the site only, and nothing for our own pages', () => {
    expect(referrerOrigin('https://search.test/q?x=1', 'https://app.test')).toBe(
      'https://search.test',
    );
    expect(referrerOrigin('https://app.test/verify?code=1', 'https://app.test')).toBe('');
    expect(referrerOrigin('', 'https://app.test')).toBe('');
  });
});

describe('maskReplayAttribute', () => {
  it('blanks attributes that repeat text and keeps what draws the page', () => {
    for (const name of ['aria-label', 'title', 'href', 'src', 'alt', 'placeholder', 'data-title']) {
      expect(maskReplayAttribute(name, 'Secret launch'), name).toBe('');
    }
    for (const name of ['class', 'style', 'viewBox', '_cssText', 'rr_width', 'data-state']) {
      expect(maskReplayAttribute(name, 'v'), name).toBe('v');
    }
  });
});
