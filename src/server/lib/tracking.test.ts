import { describe, expect, it } from 'vitest';
import { getSetting, type SettingDefinition, validateSettingValue } from '@/lib/config';
import type { ConfigReader } from '@/server/config/reader';
import { getProductAnalytics, getWebAnalyticsId } from './tracking';

const ORG = 'org-1';

function reader(values: Record<string, unknown>, optedOut: string[] = []): ConfigReader {
  const get = async (key: string, ids?: { orgId?: string }) => {
    if (key === 'tracking.workspaceEnabled') {
      return !optedOut.includes(ids?.orgId ?? '');
    }
    return values[key] ?? '';
  };
  return { get, getBoolean: get } as unknown as ConfigReader;
}

const CONFIGURED = {
  'tracking.gaMeasurementId': 'G-ABC123',
  'tracking.posthogHost': 'https://eu.i.posthog.com',
  'tracking.posthogKey': 'phc_abc',
  'tracking.posthogSessionReplay': false,
};

describe('getProductAnalytics', () => {
  it('is on for a member once a key is set', async () => {
    expect(await getProductAnalytics({ orgId: ORG }, reader(CONFIGURED))).toEqual({
      host: 'https://eu.i.posthog.com',
      key: 'phc_abc',
      sessionReplay: false,
    });
  });

  it('is off without a key, a session or a workspace', async () => {
    expect(await getProductAnalytics({ orgId: ORG }, reader({}))).toBeNull();
    expect(await getProductAnalytics(null, reader(CONFIGURED))).toBeNull();
  });

  it('is off while impersonating and for a workspace that opted out', async () => {
    const claim = { impersonatorId: 'admin', orgId: ORG };
    expect(await getProductAnalytics(claim, reader(CONFIGURED))).toBeNull();
    expect(await getProductAnalytics({ orgId: ORG }, reader(CONFIGURED, [ORG]))).toBeNull();
    expect(await getProductAnalytics({ orgId: 'other' }, reader(CONFIGURED, [ORG]))).not.toBeNull();
  });

  it('is off, not broken, when settings cannot be read', async () => {
    const failing = { get: () => Promise.reject(new Error('db')) } as unknown as ConfigReader;
    expect(await getProductAnalytics({ orgId: ORG }, failing)).toBeNull();
  });
});

describe('getWebAnalyticsId', () => {
  it('honours the opt-out of the workspace that publishes the page', async () => {
    expect(await getWebAnalyticsId({}, reader(CONFIGURED))).toBe('G-ABC123');
    expect(await getWebAnalyticsId({ orgId: ORG }, reader(CONFIGURED, [ORG]))).toBeNull();
    expect(await getWebAnalyticsId({ impersonating: true }, reader(CONFIGURED))).toBeNull();
    expect(await getWebAnalyticsId({}, reader({}))).toBeNull();
  });
});

describe('tracking setting shapes', () => {
  const check = (key: string, value: string) =>
    validateSettingValue(getSetting(key) as SettingDefinition, value);

  it('accepts real ids and an empty one', () => {
    expect(check('tracking.gaMeasurementId', ' G-ABC1234567 ')).toBe('G-ABC1234567');
    expect(check('tracking.gaMeasurementId', '')).toBe('');
    expect(check('tracking.posthogKey', 'phc_aB3')).toBe('phc_aB3');
    expect(check('tracking.posthogHost', 'https://ph.example.com:8443')).toBeTruthy();
  });

  it('refuses anything else', () => {
    // `phx_` is a personal API key, which is a secret.
    expect(() => check('tracking.posthogKey', 'phx_secret')).toThrow(/phc_/);
    expect(() => check('tracking.gaMeasurementId', 'G-A&l=x')).toThrow(/must look like/);
    for (const host of ['http://ph.example.com', 'javascript:alert(1)', 'https://a.b/path', '']) {
      expect(() => check('tracking.posthogHost', host), host).toThrow();
    }
  });
});
