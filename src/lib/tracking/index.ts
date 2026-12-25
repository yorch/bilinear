import { MUTATION_EVENTS, type UsageEvent } from './events';

/**
 * The one place usage events pass through. Vendors register a sink while their
 * component is mounted (`src/components/tracking/`); with none configured an
 * event goes nowhere. App code never talks to a vendor.
 */
export type TrackingSink = (event: UsageEvent) => void;

const sinks = new Set<TrackingSink>();

/** Returns a function that removes the sink again. */
export function addTrackingSink(sink: TrackingSink): () => void {
  sinks.add(sink);
  return () => {
    sinks.delete(sink);
  };
}

/** Never throws: reporting usage must not break what is being used. */
export function track(event: UsageEvent): void {
  for (const sink of sinks) {
    try {
      sink(event);
    } catch {
      // A vendor's failure is not the user's.
    }
  }
}

/** Report the mutations a GraphQL response says succeeded. */
export function trackResponse(res: { data?: Record<string, unknown>; errors?: unknown[] }): void {
  if (sinks.size === 0 || res.errors?.length || !res.data) {
    return;
  }
  for (const [field, payload] of Object.entries(res.data)) {
    if (!Object.hasOwn(MUTATION_EVENTS, field) || !payload) {
      continue;
    }
    if ((payload as { success?: boolean }).success !== false) {
      track(MUTATION_EVENTS[field]);
    }
  }
}
