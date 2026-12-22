'use client';

import { useEffect } from 'react';
import { markPageHydrated } from '@/lib/after-hydration';

/**
 * Releases `afterHydration` callbacks. Render it next to the page, inside the
 * same Suspense boundary (`(workspace)/loading.tsx`): its effect runs in the
 * commit that hydrates that boundary. In a layout above it would run too early.
 */
export function PageHydrated() {
  useEffect(markPageHydrated, []);
  return null;
}
