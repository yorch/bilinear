'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthField } from '@/components/auth/auth-field';
import {
  beginOAuth,
  GITHUB_OAUTH,
  GOOGLE_OAUTH,
  type OAuthStartConfig,
} from '@/components/auth/oauth-start';
import { GitHubIcon, GoogleIcon } from '@/components/auth/provider-icons';
import { SsoEntry } from '@/components/auth/sso-entry';
import { Button } from '@/components/ui/button';
import { useTranslations } from '@/hooks/use-translations';
import { hasSignedIn } from '@/lib/auth-session';
import { gql } from '@/lib/graphql';
import { EMAIL_LOGIN_MUTATION } from '@/lib/graphql-queries';
import { rememberPostAuthNext, safeRelativePath } from '@/lib/safe-path';
import { LOGIN_ACCOUNT_PARAM } from '@/lib/session-renewal';
import { parseSsoLoginReason, parseSsoReference, type SsoLoginReason } from '@/lib/sso-login';

// Deliberately loose: the server is the authority. This only catches the
// obvious typo so we can show a themed, localized message instead of the
// browser's native bubble.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const SSO_NOTICE_KEYS: Record<Exclude<SsoLoginReason, 'unavailable'>, string> = {
  bound: 'auth.sso.bound',
  denied: 'auth.sso.denied',
  failed: 'auth.sso.failed',
  required: 'auth.sso.required',
  used: 'auth.sso.used',
};

export interface LoginProviders {
  github: boolean;
  google: boolean;
}

export function LoginForm({ providers }: { providers: LoginProviders }) {
  const router = useRouter();
  const t = useTranslations();
  // Where to land after signing in — set when the user arrived from a link
  // that needs a session (today: an invitation). Validated as an in-app path
  // before it reaches any navigation; see safeRelativePath.
  const searchParams = useSearchParams();
  const next = safeRelativePath(searchParams.get('next'));
  // Prefilled when the user comes back from /verify via "Use a different
  // email", or when a submit fires before hydration and the page reloads.
  const [email, setEmail] = useState(searchParams.get('email') ?? '');
  const [loading, setLoading] = useState(false);
  // The provider whose redirect is in flight; disables every sign-in control
  // so a double click can't mint two state tokens.
  const [oauthPending, setOauthPending] = useState<string | null>(null);
  const ssoReason = parseSsoLoginReason(searchParams.get('sso'));
  // The workspace that turned the visitor away: SSO is the way in, so it goes
  // first, with that workspace filled in.
  const ssoOrg =
    ssoReason === 'required' || ssoReason === 'failed' || ssoReason === 'used'
      ? searchParams.get('org')
      : null;
  const ssoReference = ssoReason === 'failed' ? parseSsoReference(searchParams.get('ref')) : null;
  const [error, setError] = useState<string | null>(
    ssoReason === 'unavailable' ? t('auth.sso.unavailable') : null,
  );
  const [emailError, setEmailError] = useState<string | null>(null);
  const suspended = searchParams.get(LOGIN_ACCOUNT_PARAM) === 'suspended';
  const busy = loading || oauthPending !== null;

  // Back after signing in shows this page from the router's cache; asking the
  // server again sends the visitor on, unless they are here for another session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per visit
  useEffect(() => {
    if (hasSignedIn() && !ssoReason) {
      router.refresh();
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) {
      return;
    }
    if (!EMAIL_PATTERN.test(email.trim())) {
      setEmailError(t('auth.emailInvalid'));
      setError(null);
      return;
    }
    setEmailError(null);
    setLoading(true);
    setError(null);

    try {
      const data = await gql(EMAIL_LOGIN_MUTATION, { input: { email: email.trim(), next } });

      if (data.errors?.length) {
        setError((data.errors[0] as { message: string }).message);
        return;
      }

      // Carried in the URL so the verify step keeps the destination. The
      // mailed link carries it too, for when it opens somewhere else.
      const verifyUrl = next
        ? `/verify?email=${encodeURIComponent(email.trim())}&next=${encodeURIComponent(next)}`
        : `/verify?email=${encodeURIComponent(email.trim())}`;
      router.push(verifyUrl);
    } catch {
      setError(t('common.somethingWentWrong'));
    } finally {
      setLoading(false);
    }
  }

  const divider = (
    <div className="relative">
      <div className="absolute inset-0 flex items-center">
        <div className="w-full border-t border-border" />
      </div>
      <div className="relative flex justify-center text-xs text-muted-foreground">
        <span className="bg-background px-2">{t('common.or')}</span>
      </div>
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {suspended && (
        <p
          className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-foreground-secondary"
          role="status"
        >
          {t('auth.accountSuspended')}
        </p>
      )}
      {ssoReason && ssoReason !== 'unavailable' && (
        <p
          className="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm text-foreground-secondary"
          role="status"
        >
          {t(SSO_NOTICE_KEYS[ssoReason])}
          {ssoReference && (
            <>
              {' '}
              {t('auth.sso.reference')} <span className="select-all font-mono">{ssoReference}</span>
            </>
          )}
        </p>
      )}
      {ssoOrg && (
        <>
          <SsoEntry busy={busy} defaultKey={ssoOrg} next={next} />
          {divider}
        </>
      )}
      <form className="flex flex-col gap-4" noValidate onSubmit={handleSubmit}>
        <AuthField
          autoCapitalize="none"
          autoComplete="email"
          autoFocus={!ssoOrg}
          error={emailError}
          id="email"
          inputMode="email"
          label={t('auth.emailAddress')}
          name="email"
          onChange={e => {
            setEmail(e.target.value);
            setEmailError(null);
          }}
          placeholder={t('auth.emailPlaceholder')}
          required
          spellCheck={false}
          type="email"
          value={email}
        />

        {error && (
          <p className="text-sm text-danger-subtle-foreground" role="alert">
            {error}
          </p>
        )}

        <Button className="w-full" data-testid="email-submit" disabled={busy} type="submit">
          {loading ? t('auth.sending') : t('auth.continueWithEmail')}
        </Button>

        {(!ssoOrg || providers.google || providers.github) && divider}
        {providers.google && (
          <Button
            className="w-full"
            disabled={busy}
            onClick={() => startOAuth(GOOGLE_OAUTH)}
            type="button"
            variant="outline"
          >
            <GoogleIcon />
            {t('auth.continueWithGoogle')}
          </Button>
        )}
        {providers.github && (
          <Button
            className="w-full"
            disabled={busy}
            onClick={() => startOAuth(GITHUB_OAUTH)}
            type="button"
            variant="outline"
          >
            <GitHubIcon />
            {t('auth.continueWithGitHub')}
          </Button>
        )}
      </form>
      {!ssoOrg && <SsoEntry busy={busy} next={next} />}
    </div>
  );

  async function startOAuth(provider: OAuthStartConfig) {
    setOauthPending(provider.label);
    setError(null);
    try {
      // OAuth returns to a server-controlled redirect URI that carries none
      // of our query params, so the destination has to survive the round
      // trip out-of-band.
      rememberPostAuthNext(next);
      const failure = await beginOAuth(
        provider,
        t('auth.failedToStart', { provider: provider.label }),
      );
      if (failure) {
        setError(failure);
        setOauthPending(null);
      }
    } catch {
      setError(t('common.somethingWentWrong'));
      setOauthPending(null);
    }
  }
}
