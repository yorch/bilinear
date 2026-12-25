'use client';

import { useParams, usePathname } from 'next/navigation';
import type { PostHog } from 'posthog-js';
import { useEffect, useState } from 'react';
import { onSessionLoss } from '@/lib/client-session';
import { addTrackingSink } from '@/lib/tracking';
import {
  captureEvent,
  capturePageView,
  type ProductAnalyticsConfig,
  setPostHogRoute,
  startPostHog,
  stopPostHog,
  type TrackingIdentity,
} from '@/lib/tracking/posthog';
import { routePattern, trackingRefused } from '@/lib/tracking/privacy';

/**
 * PostHog for the signed-in app. Rendered by the workspace layout only when the
 * server says this session may be tracked, and only for as long as that layout
 * is up: leaving the workspace or losing the session stops it.
 */
export function ProductAnalytics({
  config,
  identity,
}: {
  config: ProductAnalyticsConfig;
  identity: TrackingIdentity;
}) {
  const pathname = usePathname();
  const pattern = routePattern(pathname, useParams());
  const [posthog, setPostHog] = useState<PostHog | null>(null);
  // Primitives, so a re-rendered layout does not restart anything.
  const { host, key, sessionReplay } = config;
  const { orgId, userId } = identity;

  // Before the effects below, which send events that name the route.
  useEffect(() => {
    setPostHogRoute(pattern);
  }, [pattern]);

  useEffect(() => {
    if (trackingRefused()) {
      return;
    }
    let current = true;
    let started: PostHog | null = null;
    let removeSink = () => {};
    const stop = (forget: boolean) => {
      if (!current) {
        return;
      }
      current = false;
      removeSink();
      stopPostHog(started, { forget });
      setPostHog(null);
    };
    // An expired session is the same person signing in again.
    const offLoss = onSessionLoss(loss => stop(loss !== 'expired'));
    void startPostHog({ host, key, sessionReplay }, { orgId, userId }, () => current).then(
      loaded => {
        if (loaded) {
          started = loaded;
          removeSink = addTrackingSink(event => captureEvent(loaded, event));
          setPostHog(loaded);
        }
      },
    );
    return () => {
      offLoss();
      stop(false);
    };
  }, [host, key, sessionReplay, orgId, userId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `pathname` is what makes issue-to-issue navigation, one pattern, count twice.
  useEffect(() => {
    if (posthog) {
      capturePageView(posthog);
    }
  }, [posthog, pathname]);

  return null;
}
