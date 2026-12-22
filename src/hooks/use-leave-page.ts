'use client';

import { useEffect, useRef } from 'react';

/**
 * Runs `save` when the page may be about to go: closed, reloaded, or put in the
 * background, from which phones discard it without another word. Nothing blurs or
 * unmounts then. It can run more than once.
 */
export function useLeavePage(save: () => void): void {
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') {
        saveRef.current();
      }
    };
    const onLeave = () => saveRef.current();
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', onLeave);
    return () => {
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', onLeave);
    };
  }, []);
}
