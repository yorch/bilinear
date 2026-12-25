import type { CaptureResult, PostHog, PostHogConfig } from 'posthog-js';
import type { UsageEvent } from './events';
import { maskReplayAttribute, UNKNOWN_ROUTE } from './privacy';

export interface ProductAnalyticsConfig {
  host: string;
  key: string;
  sessionReplay: boolean;
}

export interface TrackingIdentity {
  orgId: string;
  userId: string;
}

/**
 * Properties PostHog may receive. An allowlist, so that a property a future SDK
 * version starts collecting is dropped until someone adds it here.
 */
const ALLOWED_PROPERTIES = new Set([
  '$anon_distinct_id',
  '$browser',
  '$browser_language',
  '$browser_version',
  '$device_id',
  '$device_type',
  '$group_key',
  '$group_type',
  '$groups',
  '$insert_id',
  '$is_identified',
  '$lib',
  '$lib_version',
  '$os',
  '$os_version',
  '$pageview_id',
  '$process_person_profile',
  '$screen_height',
  '$screen_width',
  '$session_id',
  '$time',
  '$timezone',
  '$user_id',
  '$viewport_height',
  '$viewport_width',
  '$window_id',
  'distinct_id',
  'method',
  'source',
  'token',
]);
/** What a recording chunk adds; its contents are masked while recording. */
const SNAPSHOT_PREFIX = '$snapshot_';

let route = UNKNOWN_ROUTE;
let active = false;
let client: Promise<PostHog> | null = null;

function currentUrl(): string {
  return window.location.origin + route;
}

/** Last stop before the network: nothing is sent that is not listed here. */
export function sanitizeEvent(event: CaptureResult | null): CaptureResult | null {
  if (!event || !active) {
    return null;
  }
  const properties: CaptureResult['properties'] = {};
  for (const [name, value] of Object.entries(event.properties)) {
    if (
      ALLOWED_PROPERTIES.has(name) ||
      (event.event === '$snapshot' && name.startsWith(SNAPSHOT_PREFIX))
    ) {
      properties[name] = value;
    }
  }
  if (event.event !== '$snapshot') {
    properties.$current_url = currentUrl();
    properties.$host = window.location.host;
    properties.$pathname = route;
  }
  // `$set` and `$set_once` hold the first URL and referrer seen.
  return {
    event: event.event,
    properties,
    timestamp: event.timestamp,
    uuid: event.uuid,
  };
}

export function posthogOptions({
  host,
  sessionReplay,
}: Pick<ProductAnalyticsConfig, 'host' | 'sessionReplay'>): Partial<PostHogConfig> {
  return {
    // Flags and experiments: the config registry is this app's own.
    advanced_disable_feature_flags: true,
    api_host: host,
    // Autocapture would send the text of whatever is clicked.
    autocapture: false,
    before_send: sanitizeEvent,
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_heatmaps: false,
    capture_pageleave: false,
    // Sent by hand, once the route pattern is known.
    capture_pageview: false,
    capture_performance: false,
    // Nothing is loaded from the vendor; the recorder is in our own bundle.
    disable_external_dependency_loading: true,
    disable_product_tours: true,
    disable_session_recording: !sessionReplay,
    disable_surveys: true,
    enable_recording_console_log: false,
    // Gone with the tab, and never sent along with our own requests as a cookie
    // would be.
    persistence: 'sessionStorage',
    person_profiles: 'identified_only',
    rageclick: false,
    save_campaign_params: false,
    save_referrer: false,
    session_recording: {
      captureCanvas: { recordCanvas: false },
      maskAllInputs: true,
      maskAttributeFn: maskReplayAttribute,
      // Also what the recorder runs page addresses through.
      maskCapturedNetworkRequestFn: ({ duration, entryType, startTime }) => ({
        duration,
        entryType,
        name: currentUrl(),
        startTime,
      }),
      maskTextSelector: '*',
      recordBody: false,
      recordHeaders: false,
    },
  };
}

function load(config: ProductAnalyticsConfig, userId: string): Promise<PostHog> {
  client ??= (async () => {
    const { default: posthog } = await import('posthog-js');
    if (config.sessionReplay) {
      await import('posthog-js/dist/posthog-recorder');
    }
    posthog.init(config.key, {
      ...posthogOptions(config),
      // Known from the start, or every tab would add an anonymous visitor.
      bootstrap: { distinctID: userId, isIdentifiedID: true },
    });
    return posthog;
  })();
  return client;
}

/**
 * Start reporting as `identity`. Ids only: no name or e-mail address is sent.
 * Returns null if the SDK couldn't load (offline, or blocked by an extension);
 * a later mount tries again.
 */
export async function startPostHog(
  config: ProductAnalyticsConfig,
  { orgId, userId }: TrackingIdentity,
  isCurrent: () => boolean,
): Promise<PostHog | null> {
  let posthog: PostHog;
  try {
    posthog = await load(config, userId);
  } catch {
    client = null;
    return null;
  }
  if (!isCurrent()) {
    return null;
  }
  active = true;
  // This tab may still hold whoever's session expired in it.
  if (posthog.get_distinct_id() !== userId) {
    posthog.reset(true);
    posthog.identify(userId);
  }
  posthog.group('workspace', orgId);
  if (config.sessionReplay) {
    posthog.startSessionRecording();
  }
  return posthog;
}

/** Stop reporting. `forget` also drops the identity this tab holds. */
export function stopPostHog(posthog: PostHog | null, { forget }: { forget: boolean }): void {
  // In this order: stopping hands over what was recorded until now.
  posthog?.stopSessionRecording();
  active = false;
  if (forget) {
    posthog?.reset(true);
  }
}

export function setPostHogRoute(pattern: string): void {
  route = pattern;
}

export function captureEvent(posthog: PostHog, { name, props }: UsageEvent): void {
  posthog.capture(name, props);
}

export function capturePageView(posthog: PostHog): void {
  posthog.capture('$pageview');
}
