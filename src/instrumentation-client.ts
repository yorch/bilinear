// Browser-side Sentry bootstrap. Next.js 15.3+ loads `instrumentation-client`
// itself (Turbopack included); the old `sentry.client.config.ts` at the repo
// root was only ever picked up by the legacy webpack plugin injection, so with
// Next 16's default Turbopack build the browser SDK never initialised — no
// client errors, replays or traces reached Sentry even with a DSN set.
import * as Sentry from '@sentry/nextjs';
import { SENTRY_DATA_COLLECTION } from '@/lib/sentry-data-collection';
import { mayRecordReplay, scrubAddresses } from '@/lib/sentry-privacy';

// `SENTRY_BROWSER_DSN`, put on <html> by the root layout at request time. The
// NEXT_PUBLIC_ one is inlined by `next build`, so a published image can't set it.
const dsn = document.documentElement.dataset.sentryDsn || process.env.NEXT_PUBLIC_SENTRY_DSN;

const replay = mayRecordReplay(window.location.href)
  ? Sentry.replayIntegration({ beforeAddRecordingEvent: event => scrubAddresses(event) })
  : null;

Sentry.init({
  dataCollection: SENTRY_DATA_COLLECTION,
  dsn,
  enabled: !!dsn && process.env.NODE_ENV === 'production',
  environment: process.env.NODE_ENV,
  integrations: replay ? [replay] : [],
  replaysOnErrorSampleRate: 1.0,
  replaysSessionSampleRate: 0.1,
  tracesSampleRate: 0.1,
});

// Runs for errors, traces and replay events alike, unlike `beforeSend`.
Sentry.addEventProcessor(event => scrubAddresses(event));

/** Next.js calls this before the address changes. */
export function onRouterTransitionStart(href: string, navigationType: string): void {
  if (replay && !mayRecordReplay(href)) {
    void replay.stop();
  }
  // Lets the SDK attribute a client-side navigation to the route it starts.
  Sentry.captureRouterTransitionStart(href, navigationType);
}
