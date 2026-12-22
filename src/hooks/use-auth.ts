'use client';

import { useCallback, useEffect, useState } from 'react';
import { signOut } from '@/lib/auth-session';
import { GqlError, gqlQuery, isGqlErrorCode } from '@/lib/graphql';
import { createClientLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { useTranslations } from './use-translations';

const log = createClientLogger('useAuth');

interface AuthUser {
  displayName: string;
  email: string;
  id: string;
}

interface AuthState {
  error: string | null;
  loading: boolean;
  user: AuthUser | null;
}

const VIEWER_QUERY = `
  query Viewer {
    viewer {
      id
      displayName
      email
    }
  }
`;

export function useAuth() {
  const t = useTranslations();
  const [state, setState] = useState<AuthState>({
    error: null,
    loading: true,
    user: null,
  });

  const fetchViewer = useCallback(async () => {
    try {
      const viewer = await gqlQuery<AuthUser>(VIEWER_QUERY, {}, 'viewer');
      setState({ error: null, loading: false, user: viewer });
    } catch (err) {
      // Not signed in is a state, not a failure: no error copy, no user.
      if (isGqlErrorCode(err, 'UNAUTHENTICATED')) {
        setState({ error: null, loading: false, user: null });
        return;
      }
      // A GraphQL-level failure surfaces the server's own message; a transport
      // failure has none worth showing, so it keeps the stringified throw.
      setState({
        error: err instanceof GqlError ? err.message : String(err),
        loading: false,
        user: null,
      });
    }
  }, []);

  useEffect(() => {
    fetchViewer();
  }, [fetchViewer]);

  const logout = useCallback(async () => {
    try {
      await signOut();
    } catch (err) {
      log.error('Sign out failed', err);
      toast.error(t('common.somethingWentWrong'));
      return;
    }
    // A full document load, not a client-side navigation: the store singleton
    // and the sync engine live as long as the document does.
    window.location.assign('/login');
  }, [t]);

  return { ...state, logout, refetch: fetchViewer };
}
