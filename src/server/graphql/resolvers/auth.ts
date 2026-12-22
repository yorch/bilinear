import { GraphQLError } from 'graphql';
import { safeRelativePath } from '@/lib/safe-path';
import { isValidEmail } from '../../lib/email-address';
import { childLogger } from '../../lib/logger';
import { checkAuthMutationLimit } from '../../middleware/rate-limit';
import { AccountSuspendedError, OAuthError, SsoRequiredError } from '../../services/auth.service';
import type { GraphQLContext } from '../context';

const log = childLogger({ module: 'resolver/auth' });

// Lightweight RFC-5321-ish format check. Intentionally permissive but blocks
// the most common abuse shapes (missing @, stray whitespace, overly long
// local-part or domain, control characters). Full RFC 5322 is not worth the
// complexity here; the magic link flow validates reachability by email.
function assertValidEmail(email: string): void {
  if (!isValidEmail(email)) {
    throw new GraphQLError('Invalid email address', {
      extensions: { code: 'BAD_USER_INPUT' },
    });
  }
}

async function enforceAuthLimit(
  kind: 'login' | 'verify',
  email: string,
  ctx: GraphQLContext,
): Promise<void> {
  const { exceeded } = await checkAuthMutationLimit(kind, email, ctx.clientIp);
  if (exceeded) {
    throw new GraphQLError('Too many attempts. Please try again later.', {
      extensions: { code: 'RATELIMITED' },
    });
  }
}

/** Longer than any in-app path; keeps the mailed URL a sane length. */
const MAX_NEXT_LENGTH = 1024;

/**
 * The destination to put in a sign-in mail, or null. Anyone can have a mail sent
 * to any address, so besides leaving the app it must not lead to a page that
 * signs the reader in as somebody else (`/verify` submits the code in its URL,
 * `/login` forwards to it) or straight to an API route.
 */
function mailableNext(raw: string | null | undefined): string | null {
  const next = safeRelativePath(raw);
  if (!next || next.length > MAX_NEXT_LENGTH) {
    return null;
  }
  try {
    const path = decodeURIComponent(new URL(next, 'http://app.invalid').pathname);
    return /^\/+(api|login|verify)(\/|$)/i.test(path) ? null : next;
  } catch {
    return null;
  }
}

/** `reason` lets the sign-in forms show their own localized explanation. */
function rethrowSuspended(err: unknown): void {
  if (err instanceof AccountSuspendedError) {
    throw new GraphQLError(err.message, {
      extensions: { code: 'FORBIDDEN', reason: 'ACCOUNT_SUSPENDED' },
    });
  }
}

/** Remap service-level OAuthError to the OAUTH_ERROR GraphQL code; rethrow the rest. */
function remapOAuthError(err: unknown): never {
  rethrowSuspended(err);
  if (err instanceof OAuthError) {
    throw new GraphQLError(err.message, {
      extensions: { code: 'OAUTH_ERROR' },
    });
  }
  throw err;
}

// The AuthPayload service return includes `userId`; this resolver hydrates it
// into the `user: User!` field declared in the GraphQL schema.
export const authResolvers = {
  AuthPayload: {
    user: async (parent: { userId: string }, _args: unknown, ctx: GraphQLContext) => {
      const user = await ctx.services.user.findById(parent.userId);
      if (!user) {
        throw new GraphQLError('User not found', {
          extensions: { code: 'NOT_FOUND' },
        });
      }
      return user;
    },
  },

  Mutation: {
    emailLogin: async (
      _parent: unknown,
      { input }: { input: { email: string; next?: string | null } },
      ctx: GraphQLContext,
    ) => {
      assertValidEmail(input.email);
      await enforceAuthLimit('login', input.email, ctx);
      // Anything but a path inside the app is dropped, not refused: the code in
      // the mail works without it.
      return ctx.services.auth.sendMagicLink(input.email, mailableNext(input.next));
    },

    emailVerify: async (
      _parent: unknown,
      { input }: { input: { email: string; code: string } },
      ctx: GraphQLContext,
    ) => {
      assertValidEmail(input.email);
      await enforceAuthLimit('verify', input.email, ctx);
      try {
        const result = await ctx.services.auth.verifyMagicLink(input.email, input.code);
        // Fire-and-forget audit log — errors are non-fatal. orgId is not
        // available from ctx at login time (no active session yet), so we
        // resolve it from the user's org membership asynchronously.
        if (result.userId) {
          (async () => {
            try {
              const org = await ctx.services.user.getOrganizationForUser(result.userId);
              if (org) {
                await ctx.services.auditLog.log({
                  action: 'auth.login',
                  ipAddress: ctx.clientIp,
                  metadata: { method: 'magic_link' },
                  orgId: org.id,
                  userId: result.userId,
                });
              }
            } catch (err) {
              log.warn({ err }, 'audit log failed');
            }
          })();
        }
        return result;
      } catch (err) {
        rethrowSuspended(err);
        const error = err as Error;
        if (error.name === 'InvalidCodeError') {
          throw new GraphQLError('Invalid or expired verification code', {
            extensions: { code: 'INVALID_CODE' },
          });
        }
        throw err;
      }
    },

    githubAuthExchange: async (
      _parent: unknown,
      { code, state }: { code: string; state: string },
      ctx: GraphQLContext,
    ) => {
      try {
        return await ctx.services.auth.exchangeGithubCode(code, state);
      } catch (err) {
        remapOAuthError(err);
      }
    },

    googleAuthExchange: async (
      _parent: unknown,
      { code, state }: { code: string; state: string },
      ctx: GraphQLContext,
    ) => {
      try {
        return await ctx.services.auth.exchangeGoogleCode(code, state);
      } catch (err) {
        remapOAuthError(err);
      }
    },

    logout: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      // An impersonating admin or an API key ending every session of the target
      // is not a sign-out; clearing the cookie is all it needs.
      if (ctx.userId && !ctx.impersonatorId && ctx.apiKeyScopes == null) {
        await ctx.services.auth.logout(ctx.userId, undefined, ctx.ssoOrgId);
        if (ctx.orgId) {
          ctx.services.auditLog
            .log({
              action: 'auth.logout',
              ipAddress: ctx.clientIp,
              orgId: ctx.orgId,
              userId: ctx.userId,
            })
            .catch(err => log.warn({ err }, 'audit log failed'));
        }
      }
      return { success: true };
    },

    tokenRefresh: async (
      _parent: unknown,
      { refreshToken }: { refreshToken: string },
      ctx: GraphQLContext,
    ) => {
      try {
        return await ctx.services.auth.refreshTokens(refreshToken);
      } catch (err) {
        rethrowSuspended(err);
        const error = err as Error;
        if (err instanceof SsoRequiredError) {
          throw new GraphQLError(err.message, {
            extensions: { code: 'FORBIDDEN', reason: 'SSO_REQUIRED', urlKey: err.urlKey },
          });
        }
        if (error.name === 'InvalidTokenError') {
          throw new GraphQLError('Invalid or expired refresh token', {
            extensions: { code: 'INVALID_TOKEN' },
          });
        }
        throw err;
      }
    },
  },

  Query: {
    githubAuthStart: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      try {
        return await ctx.services.auth.startGithubAuth();
      } catch (err) {
        remapOAuthError(err);
      }
    },

    googleAuthStart: async (_parent: unknown, _args: unknown, ctx: GraphQLContext) => {
      try {
        return await ctx.services.auth.startGoogleAuth();
      } catch (err) {
        remapOAuthError(err);
      }
    },
  },
};
