import { withSessionRetry } from './client-session';
import { trackResponse } from './tracking';

interface GqlResponse {
  data?: Record<string, unknown>;
  errors?: unknown[];
}

/**
 * True when the server rejected the request because it carried no valid
 * session. Requires that nothing ran (`data` empty), so a caller that repeats
 * the request cannot apply part of a mutation twice.
 */
export function isUnauthenticatedResponse(res: GqlResponse): boolean {
  const first = res.errors?.[0] as { extensions?: { code?: string } } | undefined;
  return (
    first?.extensions?.code === 'UNAUTHENTICATED' &&
    Object.values(res.data ?? {}).every(value => value === null)
  );
}

/**
 * Minimal fetch wrapper for GraphQL queries/mutations.
 * Use this in client components instead of Apollo Client.
 *
 * Inside a signed-in workspace an expired access token is renewed and the
 * request repeated once; see `client-session.ts`.
 *
 * `timeoutMs` bounds each attempt. There is no limit by default: AI calls and
 * imports may take minutes.
 */
export function gql(
  query: string,
  variables: Record<string, unknown> = {},
  { timeoutMs }: { timeoutMs?: number } = {},
): Promise<GqlResponse> {
  return withSessionRetry(() => post(query, variables, timeoutMs), isUnauthenticatedResponse);
}

async function post(
  query: string,
  variables: Record<string, unknown>,
  timeoutMs?: number,
): Promise<GqlResponse> {
  const res = await fetch('/api/graphql', {
    body: JSON.stringify({ query, variables }),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST',
    ...(timeoutMs !== undefined && { signal: AbortSignal.timeout(timeoutMs) }),
  });
  if (!res.ok) {
    throw new Error(`GraphQL request failed: ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as GqlResponse;
  trackResponse(body);
  return body;
}

export class GqlError extends Error {
  /**
   * The server's `extensions.code` discriminator (`UNAUTHENTICATED`,
   * `FORBIDDEN`, `NOT_FOUND`, `BAD_USER_INPUT`, …). Carried on the error so a
   * call site can branch on *why* a request failed without dropping back to raw
   * `gql()` — dropping the code is what previously forced every code-aware
   * caller to hand-roll its own guard.
   */
  readonly code?: string;
  /** The rest of `extensions`, e.g. the `reason` that narrows a code. */
  readonly extensions?: Record<string, unknown>;

  constructor(message: string, code?: string, extensions?: Record<string, unknown>) {
    super(message);
    this.name = 'GqlError';
    this.code = code;
    this.extensions = extensions;
  }
}

/** True when `err` is a `GqlError` carrying one of `codes`. */
export function isGqlErrorCode(err: unknown, ...codes: string[]): boolean {
  return err instanceof GqlError && err.code !== undefined && codes.includes(err.code);
}

/** A permission failure — the caller may see this simply because of who they are. */
export function isPermissionError(err: unknown): boolean {
  return isGqlErrorCode(err, 'FORBIDDEN', 'UNAUTHENTICATED');
}

/**
 * `gql()` that throws on a GraphQL-level failure instead of returning it.
 *
 * `/api/graphql` answers **HTTP 200** for every GraphQL error — validation
 * failures, UNAUTHENTICATED on an expired session, FORBIDDEN, resolver faults —
 * so `gql()` resolves normally with `data` undefined (or, for a nullable root
 * field, present-but-null alongside `errors`). Call sites that only read
 * `res.data` therefore cannot distinguish "the request failed" from "there is
 * genuinely nothing here", and render an empty list or a success toast for a
 * request the server rejected.
 *
 * Use this for every read, and for any write whose success is reported to the
 * user. `gqlQuery` unwraps `data[key]` so the caller gets the payload directly;
 * `gqlMutate` returns the whole `data` object for multi-field payloads.
 */
export async function gqlMutate(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const res = await gql(query, variables);
  if (res.errors?.length) {
    const first = res.errors[0] as {
      extensions?: { code?: string; [key: string]: unknown };
      message?: string;
    };
    throw new GqlError(
      first?.message ?? 'Request failed',
      first?.extensions?.code,
      first?.extensions,
    );
  }
  return res.data ?? {};
}

export async function gqlQuery<T>(
  query: string,
  variables: Record<string, unknown> = {},
  key?: string,
): Promise<T> {
  const data = await gqlMutate(query, variables);
  return (key ? data[key] : data) as T;
}

const DOCUMENT_FIELDS = `
  id organizationId teamId projectId creatorId parentId
  title content icon sortOrder
  createdAt updatedAt archivedAt
`;

export async function createDocument(input: {
  id?: string;
  teamId?: string;
  projectId?: string;
  parentId?: string;
  title: string;
  content?: string;
  icon?: string;
}) {
  return gql(
    `mutation DocumentCreate($input: DocumentCreateInput!) {
      documentCreate(input: $input) {
        success
        lastSyncId
        document { ${DOCUMENT_FIELDS} }
      }
    }`,
    { input },
  );
}
