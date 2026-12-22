import type { NextConfig } from 'next';
import { afterEach, describe, expect, it, vi } from 'vitest';

async function headersIn(nodeEnv: string) {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('SENTRY_DSN', undefined);
  vi.stubEnv('NEXT_PUBLIC_SENTRY_DSN', undefined);
  const config = (await import('../../next.config')).default as NextConfig;
  const [rule] = (await config.headers?.()) ?? [];
  expect(rule?.source).toBe('/:path*');
  return Object.fromEntries((rule?.headers ?? []).map(h => [h.key, h.value]));
}

describe('response security headers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('forbids framing without restricting what a page may load', async () => {
    const headers = await headersIn('development');
    expect(headers['Content-Security-Policy']).toBe("frame-ancestors 'none'");
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['Strict-Transport-Security']).toBeUndefined();
  });

  it('adds HSTS only in production', async () => {
    expect((await headersIn('production'))['Strict-Transport-Security']).toMatch(/^max-age=\d+$/);
  });
});
