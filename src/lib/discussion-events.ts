/**
 * Comments and reactions are not cached on the client: the open issue fetches
 * them. This tells it when to fetch again.
 */
export const DISCUSSION_MODELS = ['Comment', 'CommentReaction', 'IssueReaction'] as const;
export type DiscussionModel = (typeof DISCUSSION_MODELS)[number];

export interface DiscussionChange {
  /** Missing for a deletion, whose action carries only the row's own id. */
  issueId?: string;
  model: DiscussionModel;
  modelId: string;
}

const listeners = new Set<(change: DiscussionChange) => void>();

export function isDiscussionModel(modelName: string): modelName is DiscussionModel {
  return (DISCUSSION_MODELS as readonly string[]).includes(modelName);
}

export function announceDiscussionChange(change: DiscussionChange): void {
  for (const listener of [...listeners]) {
    listener(change);
  }
}

export function onDiscussionChange(listener: (change: DiscussionChange) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
