'use client';

import { useEffect, useRef } from 'react';
import { type DiscussionChange, onDiscussionChange } from '@/lib/discussion-events';

/** One refetch for a burst, such as the actions replayed after a reconnect. */
const SETTLE_MS = 150;

/** Runs `refetch` after somebody changed something `concerns` this view. */
export function useDiscussionSync(
  concerns: (change: DiscussionChange) => boolean,
  refetch: () => void,
): void {
  const latest = useRef({ concerns, refetch });
  latest.current = { concerns, refetch };

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = onDiscussionChange(change => {
      if (timer === undefined && latest.current.concerns(change)) {
        timer = setTimeout(() => {
          timer = undefined;
          latest.current.refetch();
        }, SETTLE_MS);
      }
    });
    return () => {
      off();
      clearTimeout(timer);
    };
  }, []);
}
