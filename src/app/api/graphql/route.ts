import { randomUUID } from 'node:crypto';
import type { ApolloServerPlugin, GraphQLRequestListener } from '@apollo/server';
import { ApolloServer } from '@apollo/server';
import { startServerAndCreateNextHandler } from '@as-integrations/next';
import type { GraphQLFormattedError } from 'graphql';
import { GraphQLError } from 'graphql';
import depthLimit from 'graphql-depth-limit';
import { NextRequest } from 'next/server';
import type { GraphQLContext } from '@/server/graphql/context';
import { createContext } from '@/server/graphql/context';
import { impersonationAuditPlugin } from '@/server/graphql/impersonation-audit';
import { resolvers } from '@/server/graphql/resolvers';
import { typeDefs } from '@/server/graphql/schema';
import { env } from '@/server/lib/env';
import { computeOperationComplexity, MAX_QUERY_COMPLEXITY } from '@/server/lib/graphql-complexity';
import { MAX_GRAPHQL_BODY_BYTES } from '@/server/lib/limits';
import { logger, runWithRequestContext } from '@/server/lib/logger';
import {
  isOriginStringAllowed,
  rateLimitKeyIp,
  readBodyCapped,
} from '@/server/lib/request-security';
import {
  buildRateLimitedResponse,
  checkFixedWindow,
  checkRateLimit,
  estimateComplexity,
  withRateLimitHeaders,
} from '@/server/middleware/rate-limit';
import { apiScopesAllowWrite } from '@/server/services/auth.service';

// Hard caps enforced by GraphQL validation rules — reject queries before any
// resolver runs. Complementary to the per-user rate limiter in rate-limit.ts,
// which tracks request budget over a 1-hour window. MAX_QUERY_COMPLEXITY and
// the list-aware estimator live in ../lib/graphql-complexity (unit-tested so
// the cap stays calibrated to the estimator).
const MAX_QUERY_DEPTH = 10;

// GraphQL error codes that represent expected client-side conditions (bad
// input, auth, not-found, …) rather than a server fault. These are logged at
// debug; anything else (no code, INTERNAL_SERVER_ERROR) is a server error.
const CLIENT_ERROR_CODES = new Set([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'BAD_USER_INPUT',
  'INVALID_CODE',
  'INVALID_TOKEN',
  'RATELIMITED',
  // Thrown by resolvers/auth.ts's remapOAuthError (e.g. "Invalid or expired
  // OAuth state", "no verified email") — a client-fault from a bad/expired
  // OAuth callback, never internal state, so it belongs alongside the other
  // auth-flow codes above (both for formatError passthrough and so it's
  // logged at debug rather than flagged as a server fault).
  'OAUTH_ERROR',
  // Thrown when an invitation was created but its email could not be
  // delivered (organizationInviteCreate). The invitation is rolled back and
  // the admin needs to know to retry — masking it to "Internal server error"
  // would tell them nothing and log a delivery problem as a code fault.
  'EMAIL_SEND_FAILED',
]);

// Codes that are readable to the client even though they aren't in
// CLIENT_ERROR_CODES above (that set drives server-error *logging*; this one
// drives response *masking* in formatError). Graphql-js itself stamps parse
// and validation failures with these codes before any resolver runs — they
// describe a malformed request, never internal state, so passing the
// message through is safe and expected (e.g. "Cannot query field 'x' on
// type 'Y'").
const CLIENT_READABLE_ERROR_CODES = new Set(['GRAPHQL_PARSE_FAILED', 'GRAPHQL_VALIDATION_FAILED']);

// Requests at/above this duration are always logged even when sampling is on.
const SLOW_REQUEST_MS = 1000;

// Fraction of successful, fast requests to emit an access log for (0..1).
// Server-side errors and slow requests bypass sampling and are always logged.
// Defaults to 1 (log everything); lower it (e.g. LOG_HTTP_SAMPLE_RATE=0.1) at
// high volume. An explicitly-empty value (`LOG_HTTP_SAMPLE_RATE=`) is treated
// as unset so a blank env var doesn't silently disable all sampled logs.
// Validation lives in `env.ts` (`env.LOG_HTTP_SAMPLE_RATE`).
const HTTP_LOG_SAMPLE_RATE = env.LOG_HTTP_SAMPLE_RATE;

/**
 * Apollo plugin: one structured access log per operation (operationName,
 * type, duration, HTTP status, error count) plus an error-level log for any
 * server-side fault. Runs for every request — authenticated or not — so
 * failures and anonymous traffic are visible, unlike the old per-request
 * line that only fired for authenticated requests.
 */
const observabilityPlugin: ApolloServerPlugin<GraphQLContext> = {
  async requestDidStart(): Promise<GraphQLRequestListener<GraphQLContext>> {
    const startedAt = Date.now();
    let errorCount = 0;
    let serverErrorCount = 0;
    return {
      async didEncounterErrors(rc) {
        errorCount = rc.errors.length;
        for (const err of rc.errors) {
          const code = err.extensions?.code;
          if (typeof code === 'string' && CLIENT_ERROR_CODES.has(code)) {
            continue;
          }
          serverErrorCount++;
          logger.error(
            { code: code ?? null, err, operationName: rc.operationName ?? null },
            'GraphQL resolver error',
          );
        }
      },
      async willSendResponse(rc) {
        const durationMs = Date.now() - startedAt;
        const status = rc.response.http?.status ?? 200;
        const slow = durationMs >= SLOW_REQUEST_MS;
        const sampled = HTTP_LOG_SAMPLE_RATE >= 1 || Math.random() < HTTP_LOG_SAMPLE_RATE;
        // Bypass sampling for server-side faults and slow requests only —
        // client errors (UNAUTHENTICATED, NOT_FOUND, …) are ordinary traffic
        // and must stay sample-able, else lowering the rate wouldn't cut the
        // highest-volume case. The full errorCount is still recorded.
        if (serverErrorCount > 0 || slow || sampled) {
          logger.info(
            {
              durationMs,
              errorCount,
              operationName: rc.operationName ?? null,
              operationType: rc.operation?.operation ?? null,
              serverErrorCount,
              slow,
              status,
            },
            'GraphQL request',
          );
        }
      },
    };
  },
};

/**
 * Cache the GraphQL context per request so we only call createContext once.
 * Apollo's context callback and the rate-limit check both need the context,
 * but createContext does JWT verification + service instantiation on every
 * call — we want exactly one invocation per HTTP request.
 */
const requestContextCache = new WeakMap<Request, GraphQLContext>();

const server = new ApolloServer<GraphQLContext>({
  // CSRF prevention: rejects POSTs missing a preflight-triggering header
  // (Content-Type !== application/json, or no Apollo-Require-Preflight).
  // Auth is taken from the httpOnly cookie, so without this an attacker
  // page could POST a multipart/form-urlencoded body to /api/graphql with
  // the user's cookie attached and trigger mutations. SameSite=lax helps
  // for top-level navigations but not for sub-resource POSTs.
  csrfPrevention: true,
  // No error masking previously meant unmapped errors (raw Prisma P2002/
  // P2023, unexpected throws, …) reached the client as-is — message and
  // extensions included, e.g. Prisma's own message which can quote SQL
  // column/table names. Known client-fault codes are already deliberate,
  // hand-written GraphQLErrors (see CLIENT_ERROR_CODES / mapServiceError) —
  // pass those through untouched. Everything else gets collapsed to a
  // single generic message with no extensions beyond a stable code, so
  // internals never leak. The original error is already logged server-side
  // by observabilityPlugin's didEncounterErrors hook above (which runs
  // before formatError, on the pre-masking error) — nothing here re-logs it.
  formatError(formattedError: GraphQLFormattedError): GraphQLFormattedError {
    const code =
      typeof formattedError.extensions?.code === 'string'
        ? formattedError.extensions.code
        : undefined;
    if (code && (CLIENT_ERROR_CODES.has(code) || CLIENT_READABLE_ERROR_CODES.has(code))) {
      return formattedError;
    }
    return {
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
      locations: formattedError.locations,
      message: 'Internal server error',
      path: formattedError.path,
    };
  },
  plugins: [
    observabilityPlugin,
    impersonationAuditPlugin,
    {
      // Origin allow-list: even with csrfPrevention, lock down the set of
      // origins that can hit /api/graphql. Locks out third-party sites
      // sending POSTs with `apollo-require-preflight` headers from
      // arbitrary contexts. Same-origin requests have an empty/null Origin
      // on some browsers, so allow no-Origin too.
      async requestDidStart({ contextValue: _ctx, request }) {
        const origin = request.http?.headers.get('origin') ?? null;
        if (!isOriginStringAllowed(origin)) {
          throw new GraphQLError('Origin not allowed', {
            extensions: { code: 'FORBIDDEN', http: { status: 403 } },
          });
        }
        return {};
      },
    },
    {
      // API-key scope enforcement: a request authenticated with a key that
      // lacks the `write` scope may run queries but not mutations. Centralised
      // here so every mutation is covered without per-resolver checks.
      async requestDidStart() {
        return {
          async didResolveOperation({ contextValue, operation }) {
            if (operation?.operation !== 'mutation') {
              return;
            }
            const scopes = contextValue.apiKeyScopes ?? null;
            if (scopes !== null && !apiScopesAllowWrite(scopes)) {
              throw new GraphQLError('API key lacks the "write" scope', {
                extensions: { code: 'FORBIDDEN', http: { status: 403 } },
              });
            }
          },
        };
      },
    },
    {
      // Complexity has to be evaluated per request because the limit
      // depends on actual variable values; running it as a static
      // validationRule rejects every mutation with required input
      // variables (no variables are available before parsing).
      async requestDidStart() {
        return {
          async didResolveOperation({ request, document, schema }) {
            const complexity = computeOperationComplexity({
              document,
              operationName: request.operationName,
              schema,
              variables: request.variables,
            });
            if (complexity > MAX_QUERY_COMPLEXITY / 2) {
              logger.warn({ complexity }, 'High GraphQL query complexity');
            }
            if (complexity > MAX_QUERY_COMPLEXITY) {
              // Use BAD_USER_INPUT to match the CLAUDE.md error-code
              // discriminator list — clients already know how to handle
              // it. The detail (computed vs allowed complexity) goes in
              // the message.
              throw new GraphQLError(
                `Query is too complex: ${complexity}. Maximum allowed: ${MAX_QUERY_COMPLEXITY}`,
                { extensions: { code: 'BAD_USER_INPUT' } },
              );
            }
          },
        };
      },
    },
  ],
  resolvers,
  typeDefs,
  validationRules: [depthLimit(MAX_QUERY_DEPTH)],
});

const handler = startServerAndCreateNextHandler<NextRequest, GraphQLContext>(server, {
  context: async req => {
    // Return the already-built context from the WeakMap if present;
    // fall back to creating one (handles edge cases like Apollo playground).
    return requestContextCache.get(req) ?? createContext(req);
  },
});

/** Per-IP cap on unauthenticated GraphQL requests (fixed one-minute window). */
const ANON_REQUESTS_PER_MINUTE = 120;
/** Cap on the bucket all anonymous traffic shares when client IPs are unknown. */
const ANON_REQUESTS_PER_MINUTE_UNKNOWN_IP = 1200;

async function handleRequest(req: NextRequest): Promise<Response> {
  // Build context once — createContext only reads headers/cookies, never the body.
  const ctx = await createContext(req);

  // Establish request-scoped log bindings (requestId + who) so every log line
  // emitted while handling this request — including deep in services — can be
  // correlated. See logger.ts `mixin`.
  const bindings: Record<string, unknown> = { requestId: randomUUID() };
  if (ctx.orgId) {
    bindings.orgId = ctx.orgId;
  }
  if (ctx.userId) {
    bindings.userId = ctx.userId;
  }
  if (ctx.impersonatorId) {
    bindings.impersonatorId = ctx.impersonatorId;
  }

  return runWithRequestContext(bindings, async () => {
    // Anonymous traffic gets a coarse per-IP cap. The unauthenticated surface
    // is small (login, verify, token refresh, the public roadmap) but the
    // roadmap password check runs scrypt per attempt, so without this an
    // unauthenticated caller had both an unlimited password oracle and a
    // cheap CPU-exhaustion vector. Login and verify keep their own tighter
    // per-email limits on top. With no trusted client IP everyone shares one
    // bucket with a larger cap, so the limiter never switches off.
    if (!ctx.userId) {
      const { ip, known } = rateLimitKeyIp(req);
      const { exceeded } = await checkFixedWindow(
        `rl:anon:${ip}`,
        known ? ANON_REQUESTS_PER_MINUTE : ANON_REQUESTS_PER_MINUTE_UNKNOWN_IP,
        60,
      );
      if (exceeded) {
        logger.warn({ clientIp: ctx.clientIp }, 'Anonymous rate limit exceeded');
        return buildRateLimitedResponse({ 'Retry-After': '60' });
      }
    }

    // Read the body once, under a hard cap. Apollo's handler would otherwise
    // `req.json()` an arbitrarily large upload into memory before any
    // validation runs — for anonymous callers too. req.body is a one-shot
    // ReadableStream and req.clone()'s tee semantics are unreliable in some
    // Node.js / Next.js versions (they can leave Apollo with an empty body),
    // so the buffered text is handed to Apollo in a fresh request instead.
    const rawBody = await readBodyCapped(req, MAX_GRAPHQL_BODY_BYTES);
    if (!rawBody) {
      logger.warn({ clientIp: ctx.clientIp }, 'GraphQL request body over the size cap');
      return new Response(
        JSON.stringify({
          errors: [
            {
              extensions: { code: 'BAD_USER_INPUT' },
              message: `Request body exceeds ${MAX_GRAPHQL_BODY_BYTES} bytes`,
            },
          ],
        }),
        { headers: { 'Content-Type': 'application/json' }, status: 413 },
      );
    }
    const bodyText = rawBody.toString('utf8');
    const reqForApollo = new NextRequest(req.url, {
      body: bodyText || null,
      headers: req.headers,
      method: req.method,
    });
    requestContextCache.set(reqForApollo, ctx);

    // Complexity-weighted per-user limiting for authenticated requests.
    if (ctx.userId) {
      let body: unknown;
      try {
        body = JSON.parse(bodyText);
      } catch {
        // Non-JSON or empty body — proceed without complexity estimate.
      }

      const complexity = estimateComplexity(body);
      const { exceeded, headers } = await checkRateLimit(ctx.userId, complexity);

      if (exceeded) {
        logger.warn({ complexity }, 'Rate limit exceeded');
        return buildRateLimitedResponse(headers);
      }

      const response = await handler(reqForApollo);
      // Return a cloned response with rate-limit headers (Response is immutable).
      // The per-operation access log is emitted by observabilityPlugin.
      return withRateLimitHeaders(response, headers);
    }

    return handler(reqForApollo);
  });
}

export async function GET(req: NextRequest) {
  return handleRequest(req);
}

export async function POST(req: NextRequest) {
  return handleRequest(req);
}
