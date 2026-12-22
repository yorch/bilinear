import bundleAnalyzer from '@next/bundle-analyzer';
import { withSentryConfig } from '@sentry/nextjs/config';
import type { NextConfig } from 'next';

const withBundleAnalyzer = bundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

/**
 * Sent on every response. Only framing is restricted by CSP: a script or
 * connect policy would have to account for the sync/Yjs sockets, embeds and
 * the service worker, none of which this touches. Pages may still embed other
 * sites; other sites may not embed them.
 */
const securityHeaders = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
  // The same rule for browsers without frame-ancestors.
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // Browsers ignore this over plain http. No includeSubDomains: a self-hosted
  // deployment doesn't own its siblings.
  ...(process.env.NODE_ENV === 'production'
    ? [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }]
    : []),
];

const nextConfig: NextConfig = {
  // CI starts the dev server once, from nothing, so this cache can't save it any
  // work, and restoring from it has crashed Turbopack in the middle of the e2e
  // run ("Restore of All for task … failed"), which fails every later spec.
  experimental: { turbopackFileSystemCacheForDev: !process.env.CI },
  headers: async () => [{ headers: securityHeaders, source: '/:path*' }],
  output: 'standalone',
  // Keep pino and its pretty-print transport out of the webpack/turbopack
  // server bundle. pino-pretty runs in a worker thread (via thread-stream);
  // when bundled, the worker's transport target can't be resolved at runtime
  // ("unable to determine transport target"), so logs silently vanish or the
  // logger throws on init. Externalizing loads them from node_modules instead,
  // and ensures `output: 'standalone'` traces them into the deploy bundle.
  serverExternalPackages: ['pino', 'pino-pretty', 'thread-stream'],
};

const baseConfig = withBundleAnalyzer(nextConfig);

// Only inject the Sentry webpack plugin when a DSN is configured.
// Without a DSN the plugin adds build overhead but sends nothing, so skip it.
const sentryDsn = process.env.SENTRY_DSN ?? process.env.NEXT_PUBLIC_SENTRY_DSN;

export default sentryDsn
  ? withSentryConfig(baseConfig, {
      // `automaticVercelMonitors` was dropped from the build options in SDK
      // v11. It only ever created cron monitors from a `vercel.json`, which
      // this repo does not have and never will — it deploys as containers
      // behind Traefik — so it was a no-op flag, not a lost capability.
      //
      // `disableLogger: true` was also dropped. Its job was to tree-shake the
      // SDK's own debug logging out of the client bundle; v11 spells that
      // `bundleSizeOptimizations.excludeDebugStatements`, so the intent moves
      // rather than disappears.
      bundleSizeOptimizations: { excludeDebugStatements: true },
      org: process.env.SENTRY_ORG ?? 'your-org',
      project: process.env.SENTRY_PROJECT ?? 'bilinear',
      silent: true,
      tunnelRoute: '/monitoring',
      widenClientFileUpload: true,
    })
  : baseConfig;
