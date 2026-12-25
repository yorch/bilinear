/**
 * Typed, validated accessors for server-only environment variables with a
 * safe default (ports, `APP_URL`, security feature-flag booleans, and the
 * HTTP access-log sample rate).
 *
 * Import-time safety contract (see `prisma.ts`'s lazy Proxy and `jwt.ts`'s
 * lazy `getSecret()` for the established pattern): `next build` imports
 * server modules without real secrets or a live DB, so nothing in this file
 * may throw for a MISSING value. A numeric value is only rejected when it is
 * PRESENT but malformed/out-of-range — that's the actual bug this module
 * fixes (`Number(process.env.WS_PORT ?? 3001)` silently producing `NaN` on
 * a typo, which used to surface as a confusing runtime crash far from the
 * misconfigured value instead of a clear error at boot).
 *
 * Required secrets/connection strings (`JWT_SECRET`, `JWT_REFRESH_SECRET`,
 * `DATABASE_URL`, `REDIS_URL`, …) are deliberately NOT covered here — they
 * have no safe default, and adding an eager throw for them would break the
 * build-without-secrets contract. Keep reading those directly at the point
 * of use (lazily), matching `jwt.ts`'s `getSecret()`.
 */

import { ENV_DEFAULTS, isEnvFlagSet, parseSampleRate } from '@/lib/env-defaults';

/**
 * Read a numeric env var, falling back to `default` when unset or empty.
 * Throws a clear error when the value is present but not a finite number,
 * or falls outside `[min, max]` — this is what turns a silent `NaN` (which
 * previously only surfaced later, as a runtime crash when the value was
 * used) into an immediate, actionable boot-time failure.
 *
 * Exported (not just used internally) so `env.test.ts` can exercise the
 * validation logic directly; the loader's public surface is still the
 * frozen `env` object below.
 */
export function numericEnv(
  name: string,
  opts: { default: number; min: number; max: number },
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return opts.default;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < opts.min || n > opts.max) {
    throw new Error(
      `Invalid ${name}: "${raw}" — expected a number between ${opts.min} and ${opts.max}`,
    );
  }
  return n;
}

/**
 * Read a boolean feature-flag env var. Each flag's truthiness test mirrors
 * its pre-existing convention exactly (verified against every call site
 * before consolidating here) — currently all of them use `=== '1'`.
 *
 * The predicate itself is shared with the config registry, which declares the
 * same variables for the admin console. See `src/lib/env-defaults.ts`.
 */
export function boolEnv(name: string): boolean {
  return isEnvFlagSet(process.env[name]);
}

/**
 * Fraction of successful, fast HTTP requests to log (0..1).
 *
 * Delegates to `parseSampleRate`, which the registry's `log.httpSampleRate`
 * bounds also match. Two independent parsers of one variable is how the console
 * came to report a sample rate the process was not using.
 */
function sampleRateEnv(name: string): number {
  return parseSampleRate(process.env[name]);
}

/**
 * Typed, validated server environment config. Each property is a *getter*
 * (re-reads `process.env` on every access) rather than a value snapshotted
 * once at import time:
 *
 * - It preserves the exact prior semantics of every call site this replaces
 *   — every one of them read `process.env` fresh at call time (some, like
 *   `email.ts`'s `createTransport()`, are called repeatedly), never cached
 *   at module load.
 * - It keeps existing tests that flip an env var mid-suite (e.g.
 *   `webhook.service.test.ts` setting/deleting `ALLOW_PRIVATE_WEBHOOK_URLS`
 *   between cases) working unmodified — a one-time frozen snapshot would
 *   only reflect whatever was set the first time this module was imported.
 * - For the standalone entry points that read a port once at startup
 *   (`ws/index.ts`, `yjs/index.ts`), the getter still runs — and still
 *   throws on a malformed-but-present value — at the moment they access
 *   `env.WS_PORT`/`env.YJS_PORT`, which is effectively "at boot" for those
 *   processes.
 *
 * Server-only — this module reads raw `process.env` freely and must never be
 * imported from client bundles. Deliberately excludes `NEXT_PUBLIC_*` vars
 * (a different, build-time trust boundary) and required secrets/connection
 * strings (no safe default — see the file-level doc comment).
 */
export const env = Object.freeze({
  /** Escape hatch allowing webhook URLs that resolve to private/loopback IPs (local dev only). */
  get ALLOW_PRIVATE_WEBHOOK_URLS(): boolean {
    return boolEnv('ALLOW_PRIVATE_WEBHOOK_URLS');
  },
  /** Base app URL, e.g. for building absolute links in emails/redirects. */
  get APP_URL(): string {
    return process.env.APP_URL ?? ENV_DEFAULTS.APP_URL;
  },

  /** Fail-closed the auth-mutation rate limiter on a Redis outage. */
  get AUTH_RATE_LIMIT_FAIL_CLOSED(): boolean {
    return boolEnv('AUTH_RATE_LIMIT_FAIL_CLOSED');
  },

  /**
   * Multi-cursor collaborative editing (requires the YJS server to be
   * running). Runtime counterpart to the build-time
   * `NEXT_PUBLIC_COLLAB_ENABLED`, which a deployment running a prebuilt
   * image cannot set — meaning collab was previously unreachable for those
   * deployments no matter how they configured it.
   *
   * Deliberately NOT `boolEnv`: every flag that helper covers uses `=== '1'`,
   * but this one's pre-existing documented spelling is `=== 'true'`. Both are
   * accepted so neither convention silently fails.
   */
  get COLLAB_ENABLED(): boolean {
    const raw = process.env.COLLAB_ENABLED?.trim().toLowerCase();
    return raw === 'true' || raw === '1';
  },

  /** Fraction of successful, fast requests to emit an access log for. */
  get LOG_HTTP_SAMPLE_RATE(): number {
    return sampleRateEnv('LOG_HTTP_SAMPLE_RATE');
  },

  /**
   * DSN for error reporting from the BROWSER. Runtime counterpart to the
   * build-time `NEXT_PUBLIC_SENTRY_DSN`, for the same reason as
   * `WS_PUBLIC_URL`: the published image is built without one. Not inferred
   * from `SENTRY_DSN`, because it also starts session replay.
   */
  get SENTRY_BROWSER_DSN(): string | null {
    return process.env.SENTRY_BROWSER_DSN?.trim() || null;
  },

  /** SMTP transport port. */
  get SMTP_PORT(): number {
    return numericEnv('SMTP_PORT', { default: ENV_DEFAULTS.SMTP_PORT, max: 65535, min: 1 });
  },

  /** Trust `X-Forwarded-For`/`X-Real-IP` (only behind a proxy that strips client-supplied ones). */
  get TRUST_PROXY_HEADERS(): boolean {
    return boolEnv('TRUST_PROXY_HEADERS');
  },

  /** Standalone WebSocket server port (`yarn ws:server`). */
  get WS_PORT(): number {
    return numericEnv('WS_PORT', { default: ENV_DEFAULTS.WS_PORT, max: 65535, min: 1 });
  },

  /**
   * Public endpoint the BROWSER uses to reach the WS server — a path
   * (`/ws`), an absolute URL, or a bare host. Served to the client by
   * `/api/auth/ws-ticket`.
   *
   * Deliberately NOT a `NEXT_PUBLIC_*` var even though it is public data:
   * those are inlined by `next build`, so a deployment running the published
   * image could never set it. Read at request time, it is configurable by
   * anyone who can set an environment variable on the container.
   *
   * Unset preserves the legacy `<hostname>:<NEXT_PUBLIC_WS_PORT>` behavior.
   */
  get WS_PUBLIC_URL(): string | null {
    const raw = process.env.WS_PUBLIC_URL?.trim();
    return raw ? raw : null;
  },

  /** Standalone YJS collaborative-editing server port (`yarn yjs:server`). */
  get YJS_PORT(): number {
    return numericEnv('YJS_PORT', { default: ENV_DEFAULTS.YJS_PORT, max: 65535, min: 1 });
  },

  /**
   * Public endpoint the BROWSER uses to reach the YJS server. Same shapes and
   * the same runtime-vs-build-time reasoning as `WS_PUBLIC_URL` — see
   * `src/lib/ws-url.ts`, which resolves both.
   */
  get YJS_PUBLIC_URL(): string | null {
    const raw = process.env.YJS_PUBLIC_URL?.trim();
    return raw ? raw : null;
  },
});
