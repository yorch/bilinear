// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  get_distinct_id: vi.fn(),
  group: vi.fn(),
  identify: vi.fn(),
  init: vi.fn(),
  reset: vi.fn(),
  startSessionRecording: vi.fn(),
  stopSessionRecording: vi.fn(),
}));
vi.mock('posthog-js', () => ({ default: sdk }));

import { sanitizeEvent, setPostHogRoute, startPostHog, stopPostHog } from './posthog';

const CONFIG = { host: 'https://eu.i.posthog.com', key: 'phc_x', sessionReplay: false };
const event = (properties: Record<string, unknown>, name = '$pageview') =>
  ({
    $set: { email: 'a@b.co' },
    $set_once: { $initial_current_url: 'https://x/acme' },
    event: name,
    properties,
    uuid: 'u',
  }) as never;

beforeEach(() => {
  sdk.get_distinct_id.mockReturnValue('anon');
});
afterEach(() => {
  stopPostHog(null, { forget: false });
  vi.clearAllMocks();
});

describe('sanitizeEvent', () => {
  it('sends nothing before starting and after stopping', async () => {
    expect(sanitizeEvent(event({ token: 't' }))).toBeNull();
    await startPostHog(CONFIG, { orgId: 'o', userId: 'u' }, () => true);
    expect(sanitizeEvent(event({ token: 't' }))).not.toBeNull();
    stopPostHog(null, { forget: false });
    expect(sanitizeEvent(event({ token: 't' }))).toBeNull();
  });

  it('drops titles, real addresses and person properties, and reports the route', async () => {
    await startPostHog(CONFIG, { orgId: 'o', userId: 'u' }, () => true);
    setPostHogRoute('/[workspace]/issue/[id]');
    const sent = sanitizeEvent(
      event({
        $current_url: 'https://x/acme/issue/ENG-1',
        $referrer: 'https://x/verify?code=123456',
        $session_entry_url: 'https://x/acme',
        $some_future_property: 'Secret',
        title: 'ENG-1 Secret',
        token: 't',
      }),
    );
    expect(sent).toEqual({
      event: '$pageview',
      properties: {
        $current_url: `${window.location.origin}/[workspace]/issue/[id]`,
        $host: window.location.host,
        $pathname: '/[workspace]/issue/[id]',
        token: 't',
      },
      timestamp: undefined,
      uuid: 'u',
    });
  });

  it('keeps recording data on recordings only', async () => {
    await startPostHog(CONFIG, { orgId: 'o', userId: 'u' }, () => true);
    const props = { $snapshot_data: ['x'] };
    expect(sanitizeEvent(event(props, '$snapshot'))?.properties).toEqual(props);
    expect(sanitizeEvent(event(props))?.properties).not.toHaveProperty('$snapshot_data');
  });
});

describe('startPostHog', () => {
  it('forgets another user left in the tab before identifying', async () => {
    sdk.get_distinct_id.mockReturnValue('someone-else');
    await startPostHog(CONFIG, { orgId: 'o', userId: 'u' }, () => true);
    expect(sdk.reset).toHaveBeenCalledBefore(sdk.identify);
    expect(sdk.identify.mock.calls).toEqual([['u']]);
    expect(sdk.startSessionRecording).not.toHaveBeenCalled();
  });

  it('does nothing if the page moved on while the SDK loaded', async () => {
    expect(await startPostHog(CONFIG, { orgId: 'o', userId: 'u' }, () => false)).toBeNull();
    expect(sdk.identify).not.toHaveBeenCalled();
    expect(sanitizeEvent(event({}))).toBeNull();
  });
});
