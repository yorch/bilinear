/**
 * Centralized caps/limits shared across services and GraphQL resolvers.
 * Previously each call site (audit log, platform admin, issue activities,
 * notifications, webhook deliveries, issue/comment services, favorites)
 * hand-declared its own copy of the same handful of numbers — collecting
 * them here means there's one place to read (and change) each cap.
 */

/** Standard list-pagination default page size. */
export const DEFAULT_LIST_LIMIT = 50;

/** Standard list-pagination ceiling — the maximum a caller-supplied `limit`/`first` can be clamped to. */
export const MAX_LIST_LIMIT = 200;

/** Batch-size cap for bulk mutations (issuesBulkUpdate, favorite reorder). */
export const MAX_BULK_OPERATION = 200;

export { MAX_RICH_TEXT_LENGTH } from '@/lib/rich-text-limit';

/**
 * Request-body byte caps for routes that buffer the body before they can
 * validate it. Enforced with `readBodyCapped`, which does not trust
 * Content-Length; over the cap the route answers 413.
 *
 * GraphQL: the largest legitimate payloads are a rich-text write
 * (`MAX_RICH_TEXT_LENGTH` characters — well under 1 MB even fully escaped) and
 * a CSV import, which travels whole as one `csv` string variable (500 rows by
 * default). 10 MB leaves a wide margin over both.
 */
export const MAX_GRAPHQL_BODY_BYTES = 10 * 1024 * 1024;
/** A base64 SAMLResponse plus RelayState; real assertions are tens of KB. */
export const MAX_SAML_CALLBACK_BODY_BYTES = 1024 * 1024;
/** A Slack slash-command form post: a handful of short fields. */
export const MAX_SLACK_COMMAND_BODY_BYTES = 64 * 1024;
/** Two JWTs. */
export const MAX_SESSION_BODY_BYTES = 16 * 1024;
/** A SCIM resource or PatchOp document. */
export const MAX_SCIM_BODY_BYTES = 1024 * 1024;

/**
 * Largest frame the collaborative editing server accepts. A client may send a
 * whole document at once, with its edit history, so this is far above
 * `MAX_RICH_TEXT_LENGTH`; `ws` itself would buffer 100 MiB, before any
 * authentication.
 */
export const MAX_COLLAB_FRAME_BYTES = 8 * 1024 * 1024;
/** A stored document this large is logged: it is heading for the limit above. */
export const LARGE_COLLAB_STATE_BYTES = 4 * 1024 * 1024;

/** Lower bound of the issue priority scale (0 = none). */
export const MIN_PRIORITY = 0;

/** Upper bound of the issue priority scale (4 = low). */
export const MAX_PRIORITY = 4;

/** Character-length cap for why a workspace was suspended. The dialog's field has the same. */
export const MAX_SUSPENSION_REASON_LENGTH = 500;

/** Character-length cap for a webhook's display name. */
export const MAX_WEBHOOK_NAME_LENGTH = 256;

/** Character-length cap for an organization's display name (the column is VarChar(255)). */
export const MAX_ORGANIZATION_NAME_LENGTH = 255;

/**
 * Character-length cap for a stored logo URL.
 *
 * `organizations.logo_url` is an unbounded TEXT column and the whole row is
 * broadcast as a SyncAction payload, so an unchecked value is a write
 * amplifier: it lands in every member's IndexedDB and in every subsequent
 * bootstrap.
 */
export const MAX_LOGO_URL_LENGTH = 2048;

/**
 * Cap on the serialized size of an editor document stored beside its text
 * (`bodyData` on project and initiative updates). The JSON form of a document
 * repeats node and mark names around every run of text, so it is allowed a
 * multiple of the text cap rather than the cap itself.
 */
export const MAX_RICH_TEXT_DATA_LENGTH = 400_000;

/**
 * Character-length cap for a single emoji reaction. Emoji (including ZWJ
 * sequences/skin-tone modifiers) are at most a handful of codepoints —
 * this just needs to be generous enough for any real emoji while blocking
 * an arbitrary-length string from being stored and broadcast to every
 * connected client as a "reaction".
 */
export const MAX_EMOJI_LENGTH = 32;

/**
 * Shared length guard for nullable rich-text-ish string inputs (issue
 * description, comment body, project description, initiative description,
 * etc). Each call site previously hand-rolled this exact check with its own
 * error class — centralized here so the rule ("null/undefined is fine,
 * anything longer than `max` isn't") only needs to be read once. The caller
 * supplies its own error class (via `makeError`) and field name so the
 * thrown error's type and message text are unchanged from before.
 */
export function assertMaxLength(
  value: string | null | undefined,
  max: number,
  makeError: (message: string) => Error,
  fieldName: string,
): void {
  if (value != null && value.length > max) {
    throw makeError(`${fieldName} must be ${max} characters or fewer`);
  }
}
