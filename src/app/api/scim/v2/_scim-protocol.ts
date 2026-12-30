import { MAX_SCIM_BODY_BYTES } from '@/server/lib/limits';
import { readBodyCapped } from '@/server/lib/request-security';
import { UUID_RE } from '@/server/lib/uuid';
import { MAX_PROFILE_NAME_LENGTH, sanitizeProfileName } from '@/server/services/user.service';

/** RFC 7644 §3.12 error keywords this API uses. */
type ScimErrorType =
  | 'invalidFilter'
  | 'invalidPath'
  | 'invalidSyntax'
  | 'invalidValue'
  | 'noTarget';

/** A request the IdP has to change; `withScim` answers it as a 400. */
export class ScimRequestError extends Error {
  constructor(
    message: string,
    readonly scimType: ScimErrorType = 'invalidValue',
  ) {
    super(message);
    this.name = 'ScimRequestError';
  }
}

const DEFAULT_PAGE_SIZE = 100;
export const MAX_PAGE_SIZE = 200;

/** 1-based `startIndex` + `count`; anything that is not an integer takes the default. */
export function parsePagination(params: URLSearchParams): { count: number; startIndex: number } {
  const int = (name: string, fallback: number) => {
    const raw = params.get(name);
    return raw !== null && /^-?\d{1,9}$/.test(raw.trim()) ? Number(raw) : fallback;
  };
  return {
    count: Math.min(MAX_PAGE_SIZE, Math.max(0, int('count', DEFAULT_PAGE_SIZE))),
    startIndex: Math.max(1, int('startIndex', 1)),
  };
}

/**
 * The value of `<attribute> eq "<value>"`, or null when no filter was sent.
 *
 * Any other filter is refused rather than ignored: an IdP looks a resource up
 * by filter and links the first result, so answering with the unfiltered list
 * binds it to an unrelated user or team.
 */
export function parseEqFilter(params: URLSearchParams, attribute: string): string | null {
  const raw = params.get('filter')?.trim();
  if (!raw) {
    return null;
  }
  const match = raw.match(/^(\S+)\s+eq\s+("(?:[^"\\]|\\.)*")$/i);
  if (match && match[1].toLowerCase() === attribute.toLowerCase()) {
    try {
      return JSON.parse(match[2]) as string;
    } catch {
      // An invalid escape sequence: fall through to the refusal.
    }
  }
  throw new ScimRequestError(
    `Only the filter '${attribute} eq "value"' is supported`,
    'invalidFilter',
  );
}

/** A body over `MAX_SCIM_BODY_BYTES`; `withScim` answers it as a 413. */
export class ScimPayloadTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds ${MAX_SCIM_BODY_BYTES} bytes`);
    this.name = 'ScimPayloadTooLargeError';
  }
}

export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  // Read under a hard cap: `req.json()` buffers whatever the caller sends.
  const raw = await readBodyCapped(req, MAX_SCIM_BODY_BYTES);
  if (!raw) {
    throw new ScimPayloadTooLargeError();
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ScimRequestError('Invalid JSON body', 'invalidSyntax');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ScimRequestError('Request body must be a JSON object', 'invalidSyntax');
  }
  return body as Record<string, unknown>;
}

/**
 * `active` as a boolean, or undefined when absent. Some directories (Entra ID)
 * send the strings "True"/"False". Anything unreadable is an error, never a
 * no-op: a 200 for a deactivation that did not happen leaves the user in.
 */
export function parseActive(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') {
    return value;
  }
  const text = typeof value === 'string' ? value.trim().toLowerCase() : null;
  if (text === 'true' || text === 'false') {
    return text === 'true';
  }
  throw new ScimRequestError('active must be true or false');
}

/**
 * A usable name from `name` (`{ formatted }`, else given + family name) or a
 * bare string such as `displayName`; undefined when absent or blank.
 */
export function parseName(value: unknown): string | undefined {
  let raw = value;
  if (typeof value === 'object' && value !== null) {
    const { familyName, formatted, givenName } = value as Record<string, unknown>;
    raw = formatted ?? [givenName, familyName].filter(p => typeof p === 'string').join(' ');
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const name = sanitizeProfileName(raw);
  if (name.length > MAX_PROFILE_NAME_LENGTH) {
    throw new ScimRequestError(`name must be at most ${MAX_PROFILE_NAME_LENGTH} characters`);
  }
  return name || undefined;
}

const MAX_GROUP_NAME_LENGTH = 255;

export function parseGroupName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > MAX_GROUP_NAME_LENGTH) {
    throw new ScimRequestError(`displayName must be 1-${MAX_GROUP_NAME_LENGTH} characters`);
  }
  return name;
}

/**
 * User ids from a `members` value (`[{ value: "<id>" }]`, or one such object).
 * A well-formed entry naming an unknown id is dropped here or by the org-member
 * check, since directories push groups before all of their users.
 */
export function parseMemberIds(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : [value];
  const ids = entries.map(entry => {
    const id = (entry as { value?: unknown } | null | undefined)?.value;
    if (typeof id !== 'string') {
      throw new ScimRequestError('members must be a list of { value: "<user id>" }');
    }
    return id.toLowerCase();
  });
  return [...new Set(ids)].filter(id => UUID_RE.test(id));
}

export interface ScimOperation {
  op: 'add' | 'remove' | 'replace';
  /** Lower-cased, without the schema URN prefix. */
  path: string;
  value: unknown;
}

const CORE_URN_PREFIX = /^urn:ietf:params:scim:schemas:core:2\.0:(?:user|group):/i;

/**
 * The `Operations` of a PATCH body, normalised. A path-less add/replace carries
 * an object of attributes and becomes one operation per attribute, so callers
 * handle a single shape.
 */
export function parseOperations(body: Record<string, unknown>): ScimOperation[] {
  if (!Array.isArray(body.Operations)) {
    throw new ScimRequestError('Operations must be a list', 'invalidSyntax');
  }
  return body.Operations.flatMap((raw: unknown): ScimOperation[] => {
    const { op, path, value } = (raw ?? {}) as { op?: unknown; path?: unknown; value?: unknown };
    const name = typeof op === 'string' ? op.toLowerCase() : '';
    if (name !== 'add' && name !== 'remove' && name !== 'replace') {
      throw new ScimRequestError(`Unsupported operation: ${String(op)}`, 'invalidSyntax');
    }
    if (typeof path === 'string' && path.trim()) {
      return [{ op: name, path: path.trim().replace(CORE_URN_PREFIX, '').toLowerCase(), value }];
    }
    if (name === 'remove') {
      throw new ScimRequestError('remove requires a path', 'noTarget');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new ScimRequestError('An operation without a path requires an object value');
    }
    return Object.entries(value).map(([attribute, attributeValue]) => ({
      op: name,
      path: attribute.replace(CORE_URN_PREFIX, '').toLowerCase(),
      value: attributeValue,
    }));
  });
}
