'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { useTranslations } from '@/hooks/use-translations';
import { signOut } from '@/lib/auth-session';
import { toast } from '@/lib/toast';

/** Ends the session and goes to sign-in, for pages outside the workspace shell. */
export function SignOutButton({ email }: { email: string | null }) {
  const t = useTranslations();
  const [pending, setPending] = useState(false);

  async function handleClick() {
    setPending(true);
    try {
      await signOut();
      window.location.assign('/login');
    } catch {
      toast.error(t('common.somethingWentWrong'));
      setPending(false);
    }
  }

  return (
    <Button
      className="h-auto whitespace-normal text-center"
      disabled={pending}
      onClick={() => void handleClick()}
      type="button"
      variant="link"
    >
      {email ? `${t('auth.signOutSwitch')} (${email})` : t('auth.signOutSwitch')}
    </Button>
  );
}
