import { describe, expect, it } from 'vitest';
import { mayRecordReplay, scrubAddresses } from './sentry-privacy';

describe('mayRecordReplay', () => {
  it.each([
    'https://app.test/verify?email=a%40b.c&code=123456',
    '/invite/s3cret',
    '/login',
    '/auth/google/callback?code=abc',
    '/onboarding',
  ])('refuses %s', href => {
    expect(mayRecordReplay(href)).toBe(false);
  });

  it.each(['https://app.test/acme/issue/ENG-1', '/', '/login-team/inbox'])('allows %s', href => {
    expect(mayRecordReplay(href)).toBe(true);
  });

  it('refuses an address it cannot read', () => {
    expect(mayRecordReplay('http://[')).toBe(false);
  });
});

describe('scrubAddresses', () => {
  it('strips query strings and invitation tokens at any depth, in place', () => {
    const event = {
      breadcrumbs: [{ data: { from: '/verify?email=a%40b.c&code=123456', to: '/acme' } }],
      message: 'Failed to load https://app.test/verify?code=123456 (again)',
      request: { url: 'https://app.test/invite/s3cret' },
      urls: ['https://app.test/verify?code=123456#top'],
    };
    expect(scrubAddresses(event)).toBe(event);
    expect(event).toEqual({
      breadcrumbs: [{ data: { from: '/verify', to: '/acme' } }],
      message: 'Failed to load https://app.test/verify (again)',
      request: { url: 'https://app.test/invite/[token]' },
      urls: ['https://app.test/verify#top'],
    });
  });

  it('leaves ordinary text, other values and cycles alone', () => {
    const event: Record<string, unknown> = { at: 5, message: 'Is it ready? Yes', none: null };
    event.self = event;
    scrubAddresses(event);
    expect(event.message).toBe('Is it ready? Yes');
    expect(event.self).toBe(event);
  });
});
