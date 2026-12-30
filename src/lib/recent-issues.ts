/**
 * The issues a user opened last, for the command palette. In localStorage per
 * workspace and user, and by id only: titles there would outlive both a sign-out
 * and the user's access to a private team.
 */
export interface RecentItem {
  id: string;
  visitedAt: number; // ms timestamp
}

const MAX_RECENT = 5;
const PREFIX = 'bilinear:';
const SUFFIX = ':recent-issues';

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function recentIssuesKey(workspaceKey: string, userId: string): string {
  return `${PREFIX}${workspaceKey}:${userId}${SUFFIX}`;
}

export function subscribeRecentIssues(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The stored list as text, which stays the same value until the list changes. */
export function readRecentIssues(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function parseRecentIssues(raw: string | null): RecentItem[] {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function addRecentIssue(key: string, id: string): void {
  const others = parseRecentIssues(readRecentIssues(key)).filter(item => item.id !== id);
  const items: RecentItem[] = [{ id, visitedAt: Date.now() }, ...others].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(key, JSON.stringify(items));
  } catch {
    // Storage is full or blocked: there is no list to show then.
  }
  notify();
}

function removeKeys(matches: (key: string) => boolean): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PREFIX) && matches(key)) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Nothing was stored either.
  }
  notify();
}

/** Forget every list in this browser, whoever it belongs to. */
export function clearRecentIssues(): void {
  removeKeys(key => key.endsWith(SUFFIX));
}

/**
 * Lists from before they were kept per user. Those hold titles, and nothing reads
 * them any more.
 */
export function dropLegacyRecentIssues(): void {
  removeKeys(key => /^bilinear:(?:[^:]*:)?recent-issues$/.test(key));
}
