import { findGroup, provisioning, respondWithGroup, scimError, withScim } from '../../_scim-auth';
import {
  parseGroupName,
  parseMemberIds,
  parseOperations,
  readJsonObject,
  type ScimOperation,
  ScimRequestError,
} from '../../_scim-protocol';

/**
 * SCIM 2.0 Group individual resource endpoint.
 *
 * GET    /api/scim/v2/Groups/:id — fetch team with members
 * PUT    /api/scim/v2/Groups/:id — replace displayName + member list
 * PATCH  /api/scim/v2/Groups/:id — partial update (add/remove/replace members, rename)
 * DELETE /api/scim/v2/Groups/:id — archive team
 */

type Params = { id: string };
type Group = NonNullable<Awaited<ReturnType<typeof findGroup>>>;

export const GET = withScim<Params>('Groups/:id', (_req, orgId, { id }) =>
  respondWithGroup(orgId, id),
);

export const PUT = withScim<Params>('Groups/:id', async (req, orgId, { id }) => {
  const team = await findGroup(orgId, id);
  if (!team) {
    return scimError(404, 'Group not found');
  }
  const body = await readJsonObject(req);
  const name = body.displayName === undefined ? undefined : parseGroupName(body.displayName);
  const memberIds = body.members === undefined ? undefined : parseMemberIds(body.members);

  if (name !== undefined) {
    await provisioning.renameGroup(orgId, team, name);
  }
  if (memberIds) {
    await provisioning.replaceGroupMembers(orgId, id, memberIds);
  }
  return respondWithGroup(orgId, id);
});

/** Attributes directories send that have no counterpart on a team. */
const UNSTORED_ATTRIBUTES = new Set(['externalid', 'id', 'meta', 'schemas']);

const MEMBER_FILTER = /^members\[\s*value\s+eq\s+"([^"]+)"\s*\]$/;

/**
 * Turn an operation into the write it asks for. Unsupported ones throw: a 200
 * would tell the directory that access was revoked when it was not.
 */
function planOperation(
  { op, path, value }: ScimOperation,
  orgId: string,
  team: Group,
): (() => Promise<void>) | null {
  if (path === 'displayname' && op !== 'remove') {
    const name = parseGroupName(value);
    return () => provisioning.renameGroup(orgId, team, name);
  }
  if (path === 'members') {
    // No value: every member goes (RFC 7644 §3.5.2.2).
    if (op === 'remove' && (value === undefined || value === null)) {
      return () => provisioning.removeGroupMembers(orgId, team.id, 'all');
    }
    const ids = parseMemberIds(value);
    const write = {
      add: provisioning.addGroupMembers,
      remove: provisioning.removeGroupMembers,
      replace: provisioning.replaceGroupMembers,
    }[op];
    return () => write.call(provisioning, orgId, team.id, ids);
  }
  const filtered = path.match(MEMBER_FILTER);
  if (filtered && op === 'remove') {
    const ids = parseMemberIds({ value: filtered[1] });
    return () => provisioning.removeGroupMembers(orgId, team.id, ids);
  }
  if (UNSTORED_ATTRIBUTES.has(path)) {
    return null;
  }
  throw new ScimRequestError(`Unsupported operation: ${op} ${path}`, 'invalidPath');
}

export const PATCH = withScim<Params>('Groups/:id', async (req, orgId, { id }) => {
  const team = await findGroup(orgId, id);
  if (!team) {
    return scimError(404, 'Group not found');
  }
  // Plan everything before writing anything, so a bad operation changes nothing.
  const plan = parseOperations(await readJsonObject(req)).map(op => planOperation(op, orgId, team));
  for (const write of plan) {
    await write?.();
  }
  return respondWithGroup(orgId, id);
});

export const DELETE = withScim<Params>('Groups/:id', async (_req, orgId, { id }) => {
  const team = await findGroup(orgId, id);
  if (!team) {
    return scimError(404, 'Group not found');
  }
  await provisioning.deleteGroup(orgId, team);
  return new Response(null, { status: 204 });
});
