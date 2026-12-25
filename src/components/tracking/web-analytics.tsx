'use client';

import { useParams, usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { addTrackingSink } from '@/lib/tracking';
import {
  reportEvent,
  reportPageView,
  startGoogleAnalytics,
  stopGoogleAnalytics,
} from '@/lib/tracking/google-analytics';
import { routePattern, trackingRefused } from '@/lib/tracking/privacy';

/**
 * Google Analytics for public pages: sign-in, onboarding, invitations and
 * public roadmaps. Never rendered inside a workspace. Google's script stays in
 * the document after a client-side navigation into one, so unmounting switches
 * it off.
 */
export function WebAnalytics({ measurementId }: { measurementId: string }) {
  const pathname = usePathname();
  const pattern = routePattern(pathname, useParams());
  const patternRef = useRef(pattern);
  patternRef.current = pattern;

  useEffect(() => {
    if (trackingRefused()) {
      return;
    }
    startGoogleAnalytics(measurementId, patternRef.current);
    const removeSink = addTrackingSink(reportEvent);
    return () => {
      removeSink();
      stopGoogleAnalytics(measurementId);
    };
  }, [measurementId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new path is a new view even when its pattern is the same.
  useEffect(() => {
    if (!trackingRefused()) {
      reportPageView(pattern);
    }
  }, [pathname, pattern]);

  return null;
}
